'use strict';
// Writes THIRD-PARTY-NOTICES.md: every npm package that ships in PACT (from package-lock.json, without
// development-only packages), with its version and license, and the system packages in the Docker
// image. Run after changing dependencies: node tools/third-party-notices.js
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const lock = require(path.join(root, 'package-lock.json'));
const rows = [];
for (const [p, v] of Object.entries(lock.packages)) {
  if (!p || v.dev) continue;
  const name = p.replace(/^.*node_modules\//, '');
  let lic = v.license;
  if (!lic) { try { const j = require(path.join(root, p, 'package.json')); lic = j.license || (Array.isArray(j.licenses) ? j.licenses.map(l => l.type || l).join(' OR ') : ''); } catch (e) { /* not installed */ } }
  if (!lic && /^(busboy|streamsearch)$/.test(name)) lic = 'MIT';
  rows.push(`| ${name} | ${v.version} | ${lic || 'see the package'} |`);
}
rows.sort((a, b) => a.localeCompare(b));
const out = `# Third-party notices

PACT includes the software below, each under its own license. The license texts come with each npm package (in node_modules) and, for the Docker image's system packages, in the image and the licenses folder.

## npm packages

${rows.length} packages ship in PACT (development-only packages, used for tests, are left out).

| Package | Version | License |
| --- | --- | --- |
${rows.join('\n')}

## System packages in the Docker image

From Alpine Linux, unmodified:

| Package | License | Notes |
| --- | --- | --- |
| Node.js (base image) | MIT and others | https://github.com/nodejs/node/blob/main/LICENSE |
| Chromium | BSD-3-Clause and others | The PDF engine. Its licenses: chrome://credits, and the Alpine package |
| Ghostscript | AGPL-3.0 | Turns PDFs into PDF/A. A separate, unmodified program; PACT keeps its own license, and a registration key never applies to it. License and where to get its source: licenses/Ghostscript-AGPL-3.0.txt (in the image at /usr/share/licenses/pact/) |
| Liberation fonts (font-liberation) | OFL-1.1 | licenses/Liberation-fonts-OFL-1.1.txt |
| su-exec | MIT | https://github.com/ncopa/su-exec |
`;
fs.writeFileSync(path.join(root, 'THIRD-PARTY-NOTICES.md'), out);
console.log(`Wrote THIRD-PARTY-NOTICES.md (${rows.length} npm packages).`);
