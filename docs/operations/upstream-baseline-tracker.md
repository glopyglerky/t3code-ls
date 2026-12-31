# Current upstream baseline discovery

`python3 -IB tools/nightly.py performance-baseline --repo-root .` resolves current
main and the latest published nightly without advancing the integrated pin.

Release discovery traverses the complete GitHub GraphQL release connection,
requesting only identity, tag, draft/prerelease flags and publication time. REST
list-releases advertises pages beyond its 1,000-record result cap, then rejects
them with HTTP 422. A capped REST prefix cannot establish the latest published
nightly: publication time, not tag date or creation order, selects the release.

The tracker requires a complete inventory with matching repository identity,
unique release IDs, stable total count, advancing cursors and exact final count.
GraphQL errors, changed counts, missing pages, malformed metadata, unavailable
authentication and exceeded bounds fail closed. It does not accept a partial
REST inventory when GraphQL fails. Annotated-tag resolution, moved-tag checks,
Git ancestry, immutable candidate bindings and release-performance gates remain
in force.

An existing `GITHUB_TOKEN` uses the fixed GitHub HTTPS endpoint. Otherwise the
tracker invokes `gh api graphql --hostname github.com` through the existing
GitHub CLI login. It does not read or print a credential. Transport errors are
redacted. Authentication must already be available; discovery does not sign in.

The live December 31 regression traversed all 1,027 releases in 11 metadata pages
and resolved main and published nightly successfully. Offline tests put the
winning publication after record 1,000 and cover incomplete, cyclic, changed,
wrong-repository and unavailable-authentication responses. A successful discovery
is detected evidence only; it does not qualify an integration or release.
