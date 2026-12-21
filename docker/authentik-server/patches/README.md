# Server patches

Patches applied, in file name order, to a single stock file copied out of the official
`ghcr.io/goauthentik/server` image, in a tiny image that has `git` (the server image does not).
`../Dockerfile.tak-nz` applies them via `git apply`. A patch that no longer applies fails the
image build.

Unlike the LDAP outpost's patches (`../../authentik-ldap/patches/`), these are not a source
rebuild: the server image runs its Python source directly out of `/authentik/`, so there is
nothing to compile. The build copies one official file into a throwaway `alpine` stage, applies
the patch there, and copies the result back over the official image.

## `0001-refuse-superuser-targets-for-non-superusers.patch`

**The problem.** TAK-NZ's scoped service accounts (TeamManager, CloudTAK, ai-infra's
provisioner — see `docs/SCOPED_SERVICE_ACCOUNTS.md`) hold Authentik's `reset_user_password`
and, for TeamManager, `change_user` permissions. Neither permission excludes the TARGET's
superuser status: a leaked or misused copy of any of these tokens could set the password of, or
mint a working recovery link for, an Authentik administrator (`is_superuser: true`, the
"authentik Admins" group), exactly as readily as for an ordinary managed account. Confirmed live
against Test (PDX) on 2026-12-21 with the real `tak-teammanager-service` token and a throwaway
superuser (see `TAK-NZ/nzism-ca` B-TTM-16 for the finding and `TAK-NZ/nzism-ca` B-TTM-17 for a
related finding about accounts with no enrolled authenticator).

Authentik already has one analogous guard — `enable_group_superuser` gates making someone a
superuser — but nothing gates acting on an EXISTING superuser's account through
`set_password`, `set_password_hash`, `recovery`, `recovery_email`, or a general `change_user`
PATCH.

**The fix.** `core/api/users.py`: `set_password` and `set_password_hash` refuse when the target
is a superuser and the caller is not; `_create_recovery_link` (shared by `recovery` and
`recovery_email`) does the same, checked before `request.user` is replaced with `AnonymousUser()`
for flow planning; `UserSerializer.validate` refuses a `change_user`-permission PATCH against an
existing superuser target the same way. A superuser caller is unaffected (superuser-to-superuser
is unchanged), and a non-superuser target is unaffected regardless of caller.

This is deliberately simple and absolute: the acting user must be a superuser, full stop, with no
object-level permission escape hatch (unlike `change_user` in general, which Authentik does allow
to be object-scoped). None of TAK-NZ's scoped roles use object-level grants — they are all
global, per `docs/SCOPED_SERVICE_ACCOUNTS.md` — so this does not remove a capability any of them
actually use.

**Verified** (Test (PDX) is read from, not written to, for this kind of check — this was run
against a throwaway, local Docker instance instead, `authentik-server-patched-test:2026.11.1`
built from this same patch, Postgres 16, no Redis, 2026-12-21): a scoped role holding
`reset_user_password` and `change_user` (mirroring TeamManager's actual blueprint) was refused
(403, `"User does not have permission to modify a superuser."`) on `set_password`,
`set_password_hash`, `recovery`, and a `change_user` PATCH against a throwaway superuser target,
and unaffected (204/200) against a throwaway ordinary target; `akadmin` (a superuser) was
unaffected against the superuser target on both `set_password` and `recovery`. The build was also
confirmed to fail loudly when the patch's context no longer matches.

**Provenance.** Written for this repository; not submitted upstream.

**Applies against:** tag `version/2026.11.1` (cleanly, no fuzz).

**Removal:** only if Authentik ships an equivalent guard upstream (none exists as of 2026.11.1).

## Updating to a new Authentik version

1. Bump `AUTHENTIK_VERSION`.
2. Build the image. If a patch no longer applies, open `core/api/users.py` at the new tag and
   refresh the patch's context lines (the check itself should not need to change unless Authentik
   restructures these four actions).
3. Re-run the live verification above (or an equivalent one) against the new version before
   shipping: a scoped role must still be refused against a superuser target and unaffected
   against an ordinary one.
