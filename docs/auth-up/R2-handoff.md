# AUTH-UP-R2 · Authentication without social usernames

> **Historical record.** This snapshot predates Auth profile storage retirement. See the [current ownership and migration guidance](R5A-ownership.md#r5b-closeout).

R2 changes canonical login and registration. The independent Profile service owns the handle chosen during setup. Duplicate Auth profile endpoints remain available for the later R3 transition. R2 does not remove those writers or drop their remaining columns.

## Scope and adoption

The four patches contain the working changes relative to revisions.json. The Profile patch includes R1. Use it on that base only once. The Community files were identical on local master and the observed remote e5372765, although local master was 33 commits behind. Chat changes cover seven specific test harness files only. The patches do not contain pre-existing logs, benchmarks, worktree changes or credentials. Local checkouts already have these edits. No commits, pushes or deployments were made.

1. Apply the forward migration 20261227120000_optional_auth_username before the Auth binary. It permits null usernames while preserving populated historical rows and the unique constraint. Fresh installs use the updated Prisma schema and checksum manifest. Regenerate the Auth Prisma client. After new rows exist, restoring a NOT NULL constraint would require data reconciliation. Avoid generating substitute handles during rollback.
2. Auth accepts email and password on POST /auth/register. Existing clients may temporarily supply a username for password-strength evaluation. Auth does not store it, reserve it or return it as part of the canonical principal. Password changes and resets include an existing legacy username in the policy when present. Provider signup retains issuer and subject uniqueness and the Chat outbox transaction. Google and Apple no longer generate handles, and Apple no longer stores social display names.
3. Verify email and log in. Use that bearer session on Profile. GET /api/v1/profile/setup/status returns setupRequired. Only a successful true response warrants new setup. Never reinterpret a timeout, mapping failure or authorization error as an absent profile.
4. On Profile, GET /api/v1/profile/setup/check/{handle} is advisory. POST /api/v1/profile accepts the shared body below. A conflict requires rechecking status or choosing a different handle. A retry with the same handle preserves subsequent edits.

```json
{"username":"orchid_7","displayName":"Orchid"}
```

5. GET and PATCH /api/v1/profile/{handle} use the mapped Profile identity. Both tested modes support an edit containing only displayName. The existing non-core creation form with profilePictureKey remains supported. Non-core public reads use display_name and local core reads use displayName. Profile renames use the versioned core edit contract. Treat handles as changeable. Retain the stable authentication subject and independent mapping.

## Deployment boundaries

The production owner route switch AUTH_PROFILE_OWNER_ROUTES_ENABLED defaults to off. Enabling it requires production dual mode, the HTTPS Auth introspection endpoint /internal/v2/auth/token/validate, the profile service and audience, validate scope, and a configured key identifier and secret. The switch adds only mapped-owner GET and PATCH dispatch. It does not enable graph, administrator or avatar endpoints. This opt-in was tested via dispatch tests with a simulated verifier. No hosted setting was changed.

The production owner switch does not enable the local core stack. Auth and Profile lifecycle v3 transports currently require development or test and loopback endpoints. The avatar storage fixture is also local. Keep those restrictions. A production transport, credentials, storage and lifecycle qualification plus frontend contract testing remain separate before rollout. No live Apple or Google accounts were used.

## Verification and handoff

See results.json for the final local checks. The Auth test harness used temporary PostgreSQL and Redis. Provider tests used simulated provider responses and persisted identities. Password recovery tests used synthetic recovery records. No real messages were sent. The registration fixture edits in Community, Messaging, Realtime and Chat were syntax checked. Their full application stacks were not exercised. Existing consumers may continue passing the transitional input, but must never use Auth to reserve a public username.

An early non-core smoke run hit HTTP 429 after setup polling exhausted the general Profile allowance. Setup reads now use their own per-subject budget across sessions. The final smoke journey verifies a successful profile edit and a 429 on the eleventh setup read within one minute.

R3 should reconcile Contacts display resolution and consumers of /profile/me, /profile/onboarding, /profile/image, /profile/pronouns and /username before removing these Auth endpoints. Keep consent, Chat provisioning, account deletion and safety integration intact. R4 must update grants and remove the remaining legacy password-policy reads alongside the duplicate storage.

The final run passed 422 Auth unit tests, 40 Auth integration tests, 75 focused Profile tests and four migration governance tests. The core, smoke, terminal deletion and avatar journeys all passed. The first avatar attempt lacked the pinned RustFS image. The rerun used the exact pinned digest. Static registration request checks covered 12 consumers. A Chat initializer dry run selected the forward migration exactly once. These checks do not establish full downstream runtime compatibility.
