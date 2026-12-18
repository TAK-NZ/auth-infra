# LDAP outpost patches

Patches applied, in file name order, on top of the official `goauthentik/authentik` source
at the release tag we run, when `../Dockerfile` builds the LDAP outpost binary. A patch
that no longer applies fails the image build.

## `0001-ldap-memory-searcher-dn-index.patch`

**The problem.** For a binder with the search permission (TAK Server's service account), a
base-object search for one user built a full LDAP entry for *every* cached user (attributes,
`memberOf` list, three time formats) and kept the one whose DN matched; groups did the same.
The cost of one lookup therefore grows with the size of the directory, and the number of
lookups grows with the number of users: about 16 ms and 17 MB of allocations per lookup at
5,000 users (`BenchmarkMemorySearcherSearchPermissionUserLookup`).

**The fix.** The snapshot also indexes users and groups by lower-cased DN, built in the same
pass as `usersByPk`. A base-object search for one user or group by a binder with the search
permission is answered through the index and builds one entry. Container listings, subtree
searches and binders without the search permission take the paths they took before. The same
benchmark: about 9 us and 10 KB per lookup.

**Measured** (local Authentik 2026.8.7, real outpost, synthetic directory with 29.5 groups per user, TAK lookup
shape: a base-object search of one user with no attributes, then one asking for `memberOf`; identical results from
every variant, checked by a digest of the full entries of 60 users):

| Users | | Stock 2026.8.7 | With the patch |
|---|---|---|---|
| 3,016 | lookup p50 / p95 | 20.9 / 33.3 ms | 0.5 / 0.6 ms |
| 5,016 | lookup p50 / p95 | 34.6 / 55.7 ms | 0.4 / 0.6 ms |
| 10,016 | lookup p50 / p95 | 71.6 / 110.1 ms | 0.5 / 1.0 ms |
| 10,016 | lookups per second with 4 client threads, outpost CPU | 32 at 545% | about 2,100 to 2,300 at about 90% |

**Provenance.** A backport of goauthentik/authentik
[#27120](https://github.com/goauthentik/authentik/pull/27120) (open, not yet reviewed when
vendored; the author runs it on about 6,500 users in a TAK deployment). The PR is rebased on
`main`; against `version/2026.8.7` it applies with fuzz 2 on two hunks (the context differs
by a warning in `fetch()`), and the result was reviewed and its tests and benchmark run.

**Applies against:** tag `version/2026.11.1` (cleanly, no fuzz).
**Removal:** when a release that we run contains #27120 (or an equivalent fix).

## `0002-ldap-parallel-directory-sync.patch`

**The problem.** The cached searcher reads every user and then every group one page at a
time. The time is the number of pages times the page latency, so the sync before the outpost
listens grows with the directory (estimated about 5 minutes at 10,000 users). It also ignored
errors: a failed first page produced an empty snapshot, and a failed later page was retried
forever with no pause and no limit.

**The fix.**
- `ak.ParallelPaginator` fetches the first page to learn the page count, then the others with
  up to `AUTHENTIK_LDAP__SYNC_CONCURRENCY` requests at a time (default `1`, which is
  `ak.Paginator` unchanged). Each page is tried up to 4 times with a pause that doubles; a
  client error (4xx) is not retried. It never returns a partial result.
- The cached searcher fetches users and groups at the same time. If a fetch fails, a refresh
  keeps the snapshot it already has, and the first fetch is repeated every 5 seconds until it
  works, so the outpost never answers from an empty or truncated directory.
- 2026.11.0 keeps the cached directory when a refresh fails (upstream #26420), and on a failed
  *first* fetch serves what it got. This patch keeps the refresh behaviour and replaces the
  first-fetch behaviour with the retry above; upstream's `TestMemorySearcherFirstFetchError`,
  which pinned serving a partial first fetch, is rewritten to pin the retry.

**Measured** (same setup, 10,016 users, one sync from an empty outpost to the listener opening, a local server limited
to about 2 cores): stock 162 s; patch with a concurrency of 1 (users and groups at the same time) 91 s; 4 pages at a
time 77 s; 8 pages 42 s. A smaller page size does not help (8 pages with a page size of 20: 48 s; 10: 63 s), because
the long pole is the groups, whose pages carry the member lists of the large broadcast groups. A web request to the
server during the sync took about 45 ms at the median when idle, and about 90 ms (4) and 125 ms (8) during it, with a
95th percentile of about 1.1 s. Outpost memory after the sync at 10,016 users: 1.1 to 1.25 GiB.

**Provenance.** Written for this repository; not submitted upstream. Includes unit tests
(`api_utils_parallel_test.go`).

**Applies against:** tag `version/2026.11.1` (cleanly, no fuzz).
**Removal:** when upstream fetches pages concurrently, or when this is no longer needed.

## Updating to a new Authentik version

1. Bump `AUTHENTIK_VERSION` (and the Go image digest in `../Dockerfile`, to match upstream's
   `lifecycle/container/ldap.Dockerfile` at the new tag).
2. Build the image. If a patch no longer applies, check whether upstream shipped the change
   and drop the patch, or refresh it.
