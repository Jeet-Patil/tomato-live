export const MAX_ANSWER_LENGTH = 800;

const ORDER_STAGE_RANK = Object.freeze({
  PLACED: 0,
  ACCEPTED: 1,
  READY: 2,
  PICKED_UP: 3,
  DELIVERED: 4,
  CANCELLED: 5,
});

const STATUS_PATTERNS = Object.freeze([
  { status: 'PLACED', regex: /\bplaced\b/gi },
  { status: 'ACCEPTED', regex: /\baccepted\b/gi },
  { status: 'READY', regex: /\bready\b/gi },
  { status: 'PICKED_UP', regex: /\bpicked[\s_-]+up\b/gi },
  { status: 'DELIVERED', regex: /\bdelivered\b/gi },
  { status: 'CANCELLED', regex: /\bcancel(?:l)?ed\b/gi },
]);

const NEGATION_RE =
  /\b(?:not|never|no|without|neither|nor|cannot|can't|isn't|aren't|wasn't|weren't|hasn't|haven't|hadn't|won't|wouldn't|couldn't|shouldn't|didn't|doesn't|don't)\b/i;

const FUTURE_OR_CONDITIONAL_RE =
  /\b(?:will(?:\s+be)?|to\s+be|should\s+be|would\s+be|could\s+be|might\s+be|may\s+be|going\s+to\s+be|about\s+to\s+be|expected(?:\s+to\s+be)?|estimated(?:\s+to\s+be)?|scheduled(?:\s+to\s+be)?|once|when|whenever|until|unless|before|after|if|awaiting|waiting\s+(?:for(?:\s+it)?\s+to\s+be|to\s+be)|yet\s+to\s+be|get|getting|be)\s*$/i;

const FUTURE_PREFIX_RE =
  /\b(?:will\s+be|to\s+be|should\s+be|would\s+be|could\s+be|might\s+be|may\s+be|going\s+to\s+be|about\s+to\s+be|expected\s+to\s+be|estimated\s+to\s+be|scheduled\s+to\s+be|once\s+(?:it\s+(?:is|'s)\s+|the\s+order\s+(?:is|'s)\s+)?|when\s+(?:it\s+(?:is|'s)\s+|the\s+order\s+(?:is|'s)\s+)?|until\s+(?:it\s+(?:is|'s)\s+|the\s+order\s+(?:is|'s)\s+)?|unless\s+(?:it\s+(?:is|'s)\s+)?|if\s+(?:it\s+(?:is|'s)\s+|the\s+order\s+(?:is|'s)\s+)?|after\s+(?:it\s+(?:is|'s)\s+|the\s+order\s+(?:is|'s)\s+)?|before\s+(?:it\s+(?:is|'s)\s+|being\s+)?|waiting\s+(?:for(?:\s+it)?\s+to\s+be|to\s+be)\s+|yet\s+to\s+be\s+)\s*$/i;

const PAST_TENSE_RE =
  /\b(?:was|were|had\s+been|has\s+been|have\s+been|previously|earlier|already|then|first|initially|before\s+being|after\s+being|after\s+it\s+was|since\s+(?:it\s+was|being))\b/i;

const CURRENT_CLAIM_RE =
  /\b(?:is|are|was|were|has\s+been|have\s+been|had\s+been|remains?|still|currently|now|marked(?:\s+as)?|shows?(?:\s+as)?|listed(?:\s+as)?|status\s+is|status\s*:)\b|'s\b/i;

const NON_STATUS_READY_AFTER_RE = /^\s+to\s+(?:help|assist|answer|check)\b/i;

function isEarlierStage(mentionedStatus, realStatus) {
  if (realStatus === 'CANCELLED') {
    return ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(mentionedStatus);
  }
  if (mentionedStatus === 'CANCELLED') {
    return false;
  }
  return ORDER_STAGE_RANK[mentionedStatus] < ORDER_STAGE_RANK[realStatus];
}

function getClausePrefix(text, matchIndex) {
  const rawWindow = text.slice(Math.max(0, matchIndex - 55), matchIndex);
  // Trim to the nearest sentence or strong clause boundary so earlier clauses don't mask a later claim.
  const parts = rawWindow.split(/[.!?;]|\b(?:but|however|whereas|although|though)\b|,\s*(?:and\s+)?/i);
  const clause = parts[parts.length - 1] ?? rawWindow;
  return clause;
}

function isContradictingMatch({ text, match, mentionedStatus, realStatus }) {
  const clausePrefix = getClausePrefix(text, match.index);
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 24);

  if (mentionedStatus === 'READY' && NON_STATUS_READY_AFTER_RE.test(after)) {
    return false;
  }

  // Negations (e.g., "not delivered yet", "hasn't been accepted", "no longer ready").
  const negationWindow = clausePrefix.slice(Math.max(0, clausePrefix.length - 32));
  if (NEGATION_RE.test(negationWindow)) {
    return false;
  }

  // Future, conditional, or waiting references (e.g., "waiting to be accepted", "once ready", "to be delivered").
  if (FUTURE_PREFIX_RE.test(clausePrefix) || FUTURE_OR_CONDITIONAL_RE.test(clausePrefix)) {
    return false;
  }

  // "not yet" or "<status> yet" negated earlier, or "awaiting <status>".
  const wordsBefore = clausePrefix.trim().split(/\s+/);
  const lastThree = wordsBefore.slice(-3).join(' ');
  const isHistorical = PAST_TENSE_RE.test(clausePrefix);

  // Normal order history for an earlier lifecycle stage (e.g., "was picked up" on a DELIVERED order).
  if (isEarlierStage(mentionedStatus, realStatus) && isHistorical) {
    // Still reject explicit "currently"/"now" claims about an earlier stage (e.g., "is currently READY" on PICKED_UP).
    if (/\b(?:currently|now)\b/i.test(lastThree)) {
      return true;
    }
    return false;
  }

  // Explicit uppercase enum token in the original text (e.g., "Order status: DELIVERED") or current-state phrasing.
  const exactToken = match[0];
  const isExplicitEnum = exactToken === exactToken.toUpperCase() && exactToken.length >= 5;
  if (isExplicitEnum || CURRENT_CLAIM_RE.test(clausePrefix)) {
    return true;
  }

  return false;
}

/**
 * Validates a model-generated support answer against the verified current order status.
 * Returns `{ ok: true, answer }` or `{ ok: false, reason, claimed_status? }`.
 */
export function guardAnswer({ answer, realStatus, cancelReason = null }) {
  if (typeof answer !== 'string') {
    return { ok: false, reason: 'empty_answer' };
  }

  const trimmed = answer.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty_answer' };
  }

  if (trimmed.length > MAX_ANSWER_LENGTH) {
    return { ok: false, reason: 'answer_too_long' };
  }

  if (
    realStatus === 'CANCELLED' &&
    typeof cancelReason === 'string' &&
    cancelReason.trim().length > 0
  ) {
    if (!trimmed.toLowerCase().includes(cancelReason.trim().toLowerCase())) {
      return { ok: false, reason: 'missing_cancel_reason' };
    }
  }

  if (!realStatus || !(realStatus in ORDER_STAGE_RANK)) {
    return { ok: true, answer: trimmed };
  }

  for (const { status, regex } of STATUS_PATTERNS) {
    if (status === realStatus) continue;
    regex.lastIndex = 0;

    let match;
    while ((match = regex.exec(trimmed)) !== null) {
      if (isContradictingMatch({ text: trimmed, match, mentionedStatus: status, realStatus })) {
        return {
          ok: false,
          reason: 'contradicting_status',
          claimed_status: status,
        };
      }
    }
  }

  return { ok: true, answer: trimmed };
}
