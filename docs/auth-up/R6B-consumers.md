# Auth and Profile consumer configuration

Keep the active client registry when adding a service. Merge entries by service ID in `AUTH_INTROSPECTION_CLIENTS_JSON`. Configure each new signer with a distinct key ID and secret of at least 32 characters. The registry's keys map must contain that exact pair. Use HTTPS and the v2 validation path `/internal/v2/auth/token/validate`. Keep v1 access limited to existing legacy registrations.

| Caller ID | Audience | Scope | Consumer settings |
| --- | --- | --- | --- |
| profile | profile | validate | Profile canonical bearer validation uses AUTH_INTROSPECTION_URL, AUTH_INTROSPECTION_SERVICE_ID, AUTH_INTROSPECTION_AUDIENCE, AUTH_INTROSPECTION_SCOPE, AUTH_INTROSPECTION_KEY_ID and AUTH_INTROSPECTION_SHARED_SECRET. |
| user-profile-service | profile-information | auth:subject:resolve | Profile viewer resolution uses AUTH_INTERNAL_URL and USER_PROFILE_AUTH_INTROSPECTION_KEY_ID / USER_PROFILE_AUTH_INTROSPECTION_HMAC_KEY. Keep the separate auth:activity:sessions permission only where already authorized. |
| home-feed | home-feed | auth:token:validate | The Home caller uses HOME_AUTH_ORIGIN, HOME_AUTH_KEY_ID and HOME_AUTH_SECRET. |
| community-service in the CHF harness | community-service | auth:token:validate | Match the configured canonical client's AUTH_INTROSPECTION_* values. Preserve distinct registrations for other services. |
| AUTH_CHAT_INTROSPECTION_SERVICE_ID value | chat-backend | auth:token:validate | Chat uses AUTH_CHAT_INTROSPECTION_URL, AUTH_CHAT_INTROSPECTION_KEY_ID and AUTH_CHAT_INTROSPECTION_HMAC_SECRET. |

## Profile and Home

Profile production uses NODE_ENV=production, AUTH_PROFILE_CANONICAL_AUTH_MODE=dual, ACCOUNT_LIFECYCLE_V3_ENABLED=true, AUTH_PROFILE_OWNER_ROUTES_ENABLED=true and AUTH_PROFILE_HOME_ROUTES_ENABLED=true. Keep AUTH_PROFILE_CORE_LOCAL and AUTH_CANONICAL_INTEGRATION_TEST_MODE off. Serve the same dedicated 64-hex PROFILE_GRAPH_CURSOR_SECRET across replicas. Preserve lifecycle signing, deletion fences and safety authorization. Never share a cursor secret with Auth.

Set HOME_PROFILE_ORIGIN to Profile's HTTPS origin. Supply HOME_IDENTITY_DATABASE_URL with a separate restricted login to the Home database. See Home's docs/AUTH-UP-R4A.2.md for exact column and function grants. Auth subjects, Profile IDs and Home native IDs are separate. Verify both owners before creating or using a Home correspondence.

Contact suggestions require CONTACT_PROFILE_ORIGIN and CONTACT_PROFILE_PRIVATE_KEY. Configure the corresponding public key as auth-contacts in Profile's USER_PROFILE_SERVICE_JWT_PUBLIC_KEYS alongside existing callers. The service assertion requires profiles:display:read and the original viewer token. Never substitute the account email for an unavailable profile.

## Boundaries

Auth validates a credential. It does not authorize Profile disclosure. Keep bilateral consent, the Auth reservation and Profile permit checks on Anonymous Chat reveal. Do not turn on automatic friend presence or activity. Keep the legacy login identity endpoint separate from public profile data.

Current installations use R2's optional Auth username. Historical pre-R2 seeds can require a synthetic username. Do not append the R4B manifest entry until its matching migration, generated clients, installers, recovery and owner readiness are approved. Community and Profile automatically consume listed migrations.
