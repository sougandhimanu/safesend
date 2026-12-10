// Spots personal details in a message: phone numbers, email addresses and street addresses.
// Sharing them is often fine (your own number to a friend), so this never blocks on its own. Combined with a
// threat or harassment it becomes doxxing: exposing someone's details to scare them, which is blocked.

const PHONE = /(?<![\p{L}\p{N}+])\+?\d(?:[\s.\-()]{0,2}\d){7,16}(?![\p{L}\p{N}])/gu;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/u;
// A house number followed (within a few words) by a street word, in English and common Indian address forms.
// Street words that are also everyday words ("way", "drive", "block", "place") are left out.
const STREET_WORDS = 'street|st|road|rd|avenue|ave|lane|ln|boulevard|blvd|terrace|crescent|' +
  'nagar|colony|marg|layout|main road|sector|chowk|gali|mohalla|apartments|apts|calle|rue|strasse|straße';
const ADDRESS = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:(?:house|flat|plot|door|h\\.?\\s?no\\.?|no\\.?|#)\\s*)?\\d{1,5}[a-z]?(?:[/-]\\d{1,4})?,?\\s+((?:[\\p{L}'.-]+,?\\s+){0,4})(?:${STREET_WORDS})(?![\\p{L}])`,
  'giu',
);
// "3 on the road", "2 kids in the lane": words like these between the number and the street word mean it isn't an address.
const NOT_IN_ADDRESS = new Set(['on', 'the', 'in', 'at', 'to', 'of', 'for', 'a', 'an', 'and', 'or', 'by', 'from', 'with', 'my', 'your',
  'our', 'their', 'his', 'her', 'is', 'are', 'was', 'were', 'be', 'km', 'kms', 'miles', 'mins', 'minutes', 'hours', 'hrs', 'times', 'people', 'cars', 'kids', 'per']);

/** Returns the kinds of personal details found: any of 'phone', 'email', 'address' (empty array if none). */
export function detectPersonalInfo(text) {
  const s = String(text ?? '').normalize('NFKC');
  const found = [];
  for (const m of s.matchAll(PHONE)) {
    const digits = m[0].replace(/\D/g, '').length;
    // 10-15 digits: real phone numbers. Fewer is usually a price, a time or a short code.
    if (digits >= 10 && digits <= 15 && !/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(m[0])) { found.push('phone'); break; }
  }
  if (EMAIL.test(s)) found.push('email');
  for (const m of s.matchAll(ADDRESS)) {
    const between = m[1].toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (!between.some((w) => NOT_IN_ADDRESS.has(w))) { found.push('address'); break; }
  }
  return found;
}

// Labels that turn shared personal details into doxxing.
export const DOXXING_WITH = ['threat', 'harassment', 'self_harm', 'sexual'];
