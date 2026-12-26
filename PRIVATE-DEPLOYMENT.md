# Private deployment repository

This repository is the county's private deployment of PACT and the archive of its history. It is not the distributable code.

- **Distributable code:** [tleafnexus/steadline-PACT](https://github.com/tleafnexus/steadline-PACT), with no organization's own material (RM-49.7 checks that). Changes to PACT itself go there.
- **Kept here, never in the distributable repository:** the county's starter pack (`county-starter-pack.json`: the county's organization name, BernCo theme, logo, unions and retention rule), docker-compose and environment settings for the county's server, the county SOP import tools (`tools/import_scanned_sop.py`, `tools/outline-full-sop.json`), and notes such as the README's roadmap, hosting details and test files.
- The code is in `app`, a git submodule of Steadline-PACT; `docker-compose.yml` builds from it, and `./data` stays where it was.
- The distributable repository's check for county material (test/distributable.test.js) skips any checkout that has this file.
