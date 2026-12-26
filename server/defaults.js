'use strict';
// PACT's own built-in values that a site can change. RM-49.1 copies today's into a site's settings
// once, so changing them here later never changes an existing site.
const BUILTIN_HEADER = { layout: 'classic', accent: '#285952', font: 'arial', logoMode: 'dept', appr: true, toc: true, cover: true, back: 'auto', pgnum: 'cont', pgOf: false, coverDue: false, chgAll: 50, rwPct: 60, duplex: 'double', blankNote: true };
module.exports = { BUILTIN_HEADER };
