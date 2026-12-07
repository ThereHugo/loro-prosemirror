const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The one replaced range that turns `before` into `after`.
 *
 * Several answers can exist: typing "a" inside "aaa" is an insert at any of
 * four places. They give the same string but not the same operation, and under
 * concurrent editing the operation decides where someone else's text ends up.
 * `near` is the offset at which the local user made the change; the answer
 * that starts there wins. Without it the leftmost answer is returned.
 *
 * A surrogate pair is never split.
 */
export function diffText(
  before: string,
  after: string,
  near: number | null = null,
): { index: number; remove: number; insert: string } {
  const limit = Math.min(before.length, after.length);
  const cap = near == null ? limit : Math.max(0, Math.min(near, limit));
  let left = 0;
  while (left < cap && before[left] === after[left]) {
    left++;
  }
  let right = 0;
  while (
    left + right < limit &&
    before[before.length - right - 1] === after[after.length - right - 1]
  ) {
    right++;
  }
  while (left + right < limit && before[left] === after[left]) {
    left++;
  }
  // A boundary inside a surrogate pair: take the whole pair into the change.
  if (left > 0 && isHighSurrogate(before.charCodeAt(left - 1))) {
    left--;
  }
  if (right > 0 && isLowSurrogate(before.charCodeAt(before.length - right))) {
    right--;
  }
  return {
    index: left,
    remove: before.length - left - right,
    insert: after.slice(left, after.length - right),
  };
}
