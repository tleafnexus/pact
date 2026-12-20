'use strict';
// RM-23 permissions and roles. What a role can do is a set of named permissions; roles are built
// from them. This file has no database access, so db.js (migrations) and access.js can both use it.
//
// Department permissions. Site admin is separate (accounts, departments, email, county settings,
// backups) and is not a role.
const PERMS = [
  { key: 'read', group: 'Read', label: 'Read published documents' },
  { key: 'read_restricted', group: 'Read', label: 'Read department-only parts' },
  { key: 'edit', group: 'Edit', label: 'Edit drafts and change drafts, add files, start documents' },
  { key: 'suggestions', group: 'Suggestions', label: 'Decide suggested changes' },
  { key: 'reviews', group: 'Reviews', label: 'Ask for reviews, manage them, see reports' },
  { key: 'approve', group: 'Approve and publish', label: 'Sign off, send back, publish, attach signed copies, mark a full review' },
  { key: 'memo_write', group: 'Memos', label: 'Write memos' },
  { key: 'memo_decide', group: 'Memos', label: 'Adopt, extend, rescind and delete memos' },
  { key: 'settings', group: 'Document settings', label: 'Document settings, adopted date, review cycle' },
  { key: 'header', group: 'Header and logo', label: 'Document header, department default header and logo' },
  { key: 'people', group: 'People and access', label: 'Members and roles, access requests, union access, groups, looking people up' },
  { key: 'delete', group: 'Delete and restore', label: 'Delete and restore documents' },
  { key: 'correct', group: 'Reference documents', label: 'Correct reference documents: bring in agreements (such as CBAs), proofread them and fix transcription errors' },
];
const KEYS = PERMS.map(p => p.key);
const ALL = new Set(KEYS);

// Built-in roles (presets). Viewer, Editor, Approver and Department admin have exactly what those
// roles had before RM-23, so nothing changes on upgrade. Access manager is new.
const VIEWER = ['read', 'read_restricted'];
const EDITOR = [...VIEWER, 'edit', 'memo_write', 'suggestions'];
const APPROVER = [...EDITOR, 'reviews', 'approve', 'memo_decide', 'settings', 'header'];
const PRESETS = [
  { key: 'viewer', name: 'Viewer', description: 'Reads published documents, including department-only parts.', perms: VIEWER },
  { key: 'editor', name: 'Editor', description: 'Changes drafts and change drafts, writes memos and decides suggested changes.', perms: EDITOR },
  { key: 'approver', name: 'Approver', description: 'Everything an editor does, plus reviews, approving and publishing, memo decisions, document settings and the header.', perms: APPROVER },
  { key: 'access', name: 'Access manager', description: 'Sets people up: members and roles, access requests and groups. Can read, but not edit or approve.', perms: [...VIEWER, 'people'] },
  // Correct reference documents is given on purpose (HR or labor relations), not with every department admin.
  { key: 'admin', name: 'Department admin', description: 'Every department permission, including deleting and restoring documents.', perms: KEYS.filter(k => k !== 'correct') },
];
const clean = list => [...new Set((Array.isArray(list) ? list : []).filter(k => ALL.has(k)))].sort((a, b) => KEYS.indexOf(a) - KEYS.indexOf(b));

// What the old single "role" column says for a set of permissions (kept in step for older reads).
const summary = set => (set.has('delete') && set.has('people') ? 'admin' : set.has('approve') ? 'approver' : set.has('edit') ? 'editor' : 'viewer');

module.exports = { PERMS, KEYS, ALL, PRESETS, clean, summary };
