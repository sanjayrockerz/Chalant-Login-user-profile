# AUTH-UP-R3 · Local API retirement

> **Historical record.** This snapshot predates Auth profile storage retirement. See the [current ownership and migration guidance](R5A-ownership.md#r5b-closeout).

Auth no longer registers its ProfileController, UsernameController or CanonicalProfileService. The duplicate operations below return 404 from the local application. The old implementation files and their isolated test fixtures remain unregistered. The database columns, grants for existing fields, and historical migrations remain intact. No hosted configuration or data was changed.

| Former Auth operations | Current owner and behavior |
| --- | --- |
| GET and PATCH /profile/me | Use Auth GET /auth/me for the principal. Read and edit the mapped handle on Profile at /api/v1/profile/{handle}. |
| GET and PATCH /profile/onboarding | Profile GET /api/v1/profile/setup/status checks mapping. POST /api/v1/profile with username and displayName creates it. Mapping status does not reproduce the old progress enum. |
| GET /username/available and POST /username | Profile GET /api/v1/profile/setup/check/{handle} is advisory. Creation reserves the handle. Later renames follow Profile's versioned edit contract. |
| POST /profile/pronouns and POST /profile/image | Use Profile's supported profile edit and avatar workflows. Arbitrary image URL writes have no direct replacement. Production support for these fields and routes needs separate qualification. |

Auth retains credentials, policy and terms acceptance (including /profile/policy/accept), sessions, lifecycle, contact matching and consent. Its internal HTTP load script now measures /auth/me. Compare new measurements only with the same operation. No capacity claim was made.

## Dependency evidence

The owner confirmed that no frontend exists. Local source inspection covered Auth, Profile, Community including Messaging and Realtime, Chat, Home Feed, Curation, Knowledge and Editorial Oversight. No other direct application caller of the eight operations was identified. This scan cannot rule out dynamic paths, unshared services, other revisions or deployed consumers.

* Contacts was reading Auth storage directly. After matching and committing, Auth now sends batches of at most 100 canonical subjects to Profile POST /api/v1/internal/profiles/batch. The existing viewer token and separately signed Contacts service identity allow Profile to evaluate current visibility. Contact identifiers and hashes stay in Auth. No stale Auth display fallback is used.
* The local journey ran Auth and Profile with disposable PostgreSQL and Redis. It exercised the actual Community ProfileDisplayClient and Messaging MessagingProfileIdentityClient over HTTP using synthetic test configuration, separate service identities and a verified session. It checked an edit, a block, conflicting Auth fields and outage behavior. The block and conflicting fields were seeded in the disposable databases. No full Community, Messaging or Realtime server was started. The Community checkout was bde42295, behind the observed remote. Recheck the shipping revision before rollout.
* Chat 1e1731c defaults to local identity and has an optional /users/{id} lookup. Home Feed 7a2df02 materializes user details from claims. These are separate identity paths. Neither was shown to call a retired operation. Neither was verified to read current Profile data. Knowledge 24ef616, Curation f40423d and Editorial Oversight e499943 were source checks only. Friend presence and dependent activity remain disabled.
* The Auth integration suite includes explicitly mounted legacy controller fixtures and a stubbed Contacts display provider. The registered application tests and two-service journey supply the route and transport evidence. A rehearsal removed the registrations from a disposable build before the source edit. The final run used freshly compiled source.

## Configuration and rollout

1. Apply the R2 changes first. The two patches here are incremental against the R2 local state. They are already present in the local checkouts. Reverse applicability was checked without changing either checkout.
2. Configure Profile owner routes and Auth introspection as documented in R2. In Profile's USER_PROFILE_SERVICE_JWT_PUBLIC_KEYS JSON map, preserve all existing service keys and add auth-contacts with a dedicated RSA public key. A map replaces the single-key fallback, so provision every existing caller when switching. Keep previous keys scoped to their service. Contacts has profiles:display:read only.
3. On Auth set CONTACT_PROFILE_ORIGIN to the trusted HTTPS Profile origin without a trailing slash or path. Set CONTACT_PROFILE_PRIVATE_KEY from the matching private key through the secret manager. Preserve secure contact hashing and discovery consent. Check restricted database rights to use hashed_contacts_id_seq and contact_suggestions_id_seq. Only the disposable installer was changed. No live keys or permissions were provisioned.
4. A failed nonempty lookup returns 503 for GET /contacts/suggestions. A committed POST /contacts/upload returns 202 with profile_availability UNAVAILABLE and no suggestions. Retry the read. Hidden matches are omitted. On partial pages use has_next and the original page size even after an empty result. Exact totals are omitted when visibility for other pages is unknown. A blocked duplicate upload returns 429.
5. To repeat the contacts journey under the shared reservation, use the Profile checkout with built services and the environment below. UP_AUTH_DIST and UP_PROFILE_DIST can point to isolated build roots. Run only on the disposable local stack.

```sh
NODE_ENV=test UP_CONTACTS_COMMUNITY_ROOT="$HOME/Developer/Community-group-chat-w17" \
node scripts/up-local/account-lifecycle.cjs \
  "$HOME/Developer/Chalant-Login-user-profile/services/personal-email-signup-backend" \
  "$HOME/Developer/Chalant-Login-user-profile" contacts
```

An early outage check reused a duplicate upload and revealed an anomaly rejection wrapped as 500. The implementation preserves 429 and tests a fresh upload during an outage separately. A run without NODE_ENV=test refused the loopback origin. Production HTTPS enforcement remains in place.

Before deployment verify actual service settings, all external callers, shipping client revisions and Profile owner and avatar support in the target environment. No hosted CI, staging, deployment or production acceptance is claimed. Roll back the application pair to the R2 state if required, keeping the R2 schema. R4 still needs a field-by-field review of dormant code, password policy, grants, schema and migration rehearsals before any column drop.
