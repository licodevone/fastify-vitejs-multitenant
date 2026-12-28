export const candidateDatePositions = new Set(['BEFORE', 'SAME_DAY', 'AFTER']);

// Compare the document's local date to the statement's posting date in either perspective.
export function matchesCandidateDatePosition(days, position) {
  return `CASE ${position}::text WHEN 'BEFORE' THEN (${days}) < 0
    WHEN 'SAME_DAY' THEN (${days}) = 0 WHEN 'AFTER' THEN (${days}) > 0 ELSE true END`;
}
