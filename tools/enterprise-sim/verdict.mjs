// Department verdict validation for the enterprise simulation.
//
// Measured failure modes (2026-12-28 run): ACP departments echoed the
// placeholder enum ("approve|conditional|reject|insufficient_data")
// verbatim, and one returned a conversation summary instead of a
// verdict. Neither may ever count as approval. validateVerdict is the
// single gate: anything that is not one JSON object with a concrete
// vote and known evidence IDs is invalid and must be retried or
// treated as insufficient_data — never as approve.
export const VOTES = ['approve', 'conditional', 'reject', 'insufficient_data'];
export const BLOCKER_CODES = ['CERTIFICATION', 'CAPACITY', 'PPM', 'AUDIT_SCORE',
  'PPK_SAFETY_LOW', 'PPK_MAJOR_LOW', 'MSA_MARGINAL', 'MSA_NDC_LOW',
  'DIMENSIONAL_FAIL', 'MATERIAL_FAIL', 'SAFETY_STOCK_LOW',
  'REACH_INCOMPLETE', 'CRITICAL_CVE', 'PSW_NOT_APPROVED',
  'MAJOR_AUDIT_OPEN', 'PPAP_SUPPLIER_MISMATCH', 'PPAP_MISSING',
  'INVALID_CONTRACT_YEARS', 'INVALID_CASE_FIELDS'];
export const MAX_EVIDENCE_IDS = 3;

export function validateVerdict(text, { role, evidenceIds } = {}) {
  const fail = reason => ({ ok: false, reason, vote: 'insufficient_data' });
  if (typeof text !== 'string' || !text.trim()) return fail('empty reply');
  let body = text.trim();
  const fenced = body.match(/^```(?:json)?\n([\s\S]*?)\n```$/);
  if (fenced) body = fenced[1].trim();
  let value;
  try { value = JSON.parse(body); } catch { return fail('not a single JSON object'); }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail('not a JSON object');
  if (role && value.role !== role) return fail(`role mismatch: ${value.role}`);
  if (!VOTES.includes(value.vote))
    return fail(`vote is not a concrete decision: ${value.vote}`);
  const codes = Object.hasOwn(value, 'blocker_codes') ? value.blocker_codes
      : Object.hasOwn(value, 'blockerCodes') ? value.blockerCodes : [];
  if (!Array.isArray(codes)) return fail('blocker_codes is not an array');
  const unknownCodes = codes.filter(code => !BLOCKER_CODES.includes(code));
  if (unknownCodes.length)
    return fail(`unknown blocker_codes: ${unknownCodes.join(',')}`);
  if (value.vote === 'approve' && codes.length)
    return fail(`approve verdict carries blocker_codes: ${codes.join(',')}`);
  const ids = value.evidence_ids ?? value.evidenceIds ?? [];
  if (!Array.isArray(ids) || !ids.length) return fail('no evidence_ids');
  if (ids.length > MAX_EVIDENCE_IDS)
    return fail(`too many evidence_ids: ${ids.length} > ${MAX_EVIDENCE_IDS}`);
  if (evidenceIds) {
    const unknown = ids.filter(id => !evidenceIds.includes(id));
    if (unknown.length) return fail(`unknown evidence_ids: ${unknown.join(',')}`);
  }
  return { ok: true, vote: value.vote, verdict: value };
}

export function retryPrompt(role, reason) {
  return `Your previous reply was invalid (${reason}). Reply with ONLY one JSON object, no prose, no summary, no placeholder values: {"role":"${role}","vote":"approve","evidence_ids":["EV-..."]} where vote is exactly one of approve, conditional, reject, insufficient_data and evidence_ids are real IDs from the task.`;
}
