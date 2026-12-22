'use strict';
// RM-47 first and last name. Accounts keep users.name as the legal full name ("First Last"), which
// every record and notice already uses, and add first_name and last_name (both required) and an
// optional preferred_name the person sets themselves. Everyday places (greetings, the top bar,
// people lists and pickers) use the preferred name; anything official (sign-offs, approvals,
// delegations, acknowledgments, the activity log, exports, View as) uses the legal name.
const SUFFIX = /^(jr|sr|ii|iii|iv|v|md|phd|esq)\.?$/i;
// Split one "Name" into first and last at the last space, saying when a person should check it.
function split(name) {
  const s = String(name || '').replace(/\s+/g, ' ').trim();
  if (s.includes(',')) { // "Leaf, Tyler"
    const [l, ...f] = s.split(','); const first = f.join(',').trim(), last = l.trim();
    return { first, last, check: f.length > 1 || !first || !last ? 'Has a comma: check which is the first name and which the last.' : '' };
  }
  const w = s.split(' ').filter(Boolean);
  if (w.length < 2) return { first: w[0] || '', last: '', check: 'Only one word: add the last name.' };
  const first = w.slice(0, -1).join(' '), last = w[w.length - 1];
  const check = SUFFIX.test(last) ? 'Ends with a suffix (such as Jr. or III): check the last name.' : w.length > 2 ? 'More than two words: check where the first name ends.' : '';
  return { first, last, check };
}
const full = (first, last) => `${String(first || '').trim()} ${String(last || '').trim()}`.trim();
// The name for everyday use: "MJ Cordova", or the legal name when there's no preferred name.
const shown = u => (u && u.preferred_name ? full(u.preferred_name, u.last_name) : (u && u.name) || '');
// The name to greet someone by: "MJ", or their legal first name.
const greet = u => (u && (u.preferred_name || u.first_name || String(u.name || '').split(' ')[0])) || '';
// Sorting people: last name, then first.
const sortKey = u => `${(u.last_name || u.name || '').toLowerCase()}\u0000${(u.first_name || '').toLowerCase()}`;
const byLast = (a, b) => sortKey(a).localeCompare(sortKey(b));
module.exports = { split, full, shown, greet, byLast, SUFFIX };
