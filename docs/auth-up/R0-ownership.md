# AUTH-UP R0 and R1 integration record

Reviewed Auth b84f4f5 and bigdaddyhara/user-profile 08fd646. This is a pre-launch transition with no real user migration per the owner. Preserve shared databases, historical migrations and synthetic qualification evidence.

## Integration contract

Auth owns credentials, verified email, provider links, account state, sessions and the subject. Profile authenticates the bearer through POST /internal/v2/auth/token/validate, checks lifecycle eligibility and resolves auth_profile_mappings. The Profile UUID is independently allocated. Never use an Auth UUID as a Profile UUID.

Use the same verified Auth access token at Profile. These paths are on the Profile host.

1. GET /api/v1/profile/setup/status after login or resume. Only a successful response with setupRequired true starts setup. A mapped user gets setupRequired false and their Profile username. Do not infer missing setup from 401, 404, rate limiting, timeouts or unavailable mapping storage.
2. GET /api/v1/profile/setup/check/{candidate} returns only available. This is advisory. The ordinary check route still requires a mapping.
3. POST /api/v1/profile creates the profile and mapping. Retry the same handle after an interrupted response. On conflict recheck status before selecting another handle. The local core body requires username and displayName. The existing non-core create DTO requires username and profilePictureKey. Resolve this contract difference before switching clients.
4. Read status again and use the returned Profile handle. Local core permits canonical profile reads and edits. Production dual mode restricts those routes. A passing local journey does not enable production traffic. Default legacy mode alone does not connect these flows.

## Retirement inventory

| Surface | Required follow-up |
| --- | --- |
| src/app.module.ts and src/user under services/personal-email-signup-backend | Retire registered GET/PATCH profile/me and profile/onboarding, POST profile/pronouns and profile/image, GET username/available and POST username after client replacement. UserModule deliberately leaves the older UserController unregistered. Check helpers, tests, audit emitters and legacy signup paths as well. |
| canonical-auth/controller, service, types, recovery and provider services | Registration requires username. Principal construction, session queries and password checks consume it. Google and Apple generate handles. Apple also writes displayName. Remove these dependencies together, preserving password policy and provider identity uniqueness. |
| contacts/contact-matching.service.ts, contacts.repository.ts, contact-suggestion.service.ts | Replace stored displayName and profileImageUrl reads with viewer-authorized Profile display resolution. Verify caller scope and consent first. Keep opt-out, phone matching and contact deletion. Suppress unavailable display data. |
| prisma/auth.schema.prisma User | Remove username, normalizedUsername, displayUsername, usernameUpdatedAt, displayName, profileImageUrl and pronouns through a forward migration after all consumers move. Decide onboardingStatus and onboardingCompletedAt by purpose. Keep eligibility, terms, phone, allowContactDiscovery and account lifecycle fields. |
| Profile scripts/up-local/account-stack-install.cjs and account-lifecycle.cjs | Update explicit column grants, pinned migration list and registration fixtures in step with Auth. Rehearse fresh and synthetic upgrade databases. |
| Cross-service delivery | Preserve token validation, Chat provisioning, deletion receipts, lifecycle v3, safety ordering, pair state, protective authorization and platform roles. Keep friend presence and dependent activity disabled. |

## Consumer evidence and release gates

Community bde42295 scripts/auth1-process-acceptance.cjs and Chat 1e1731c scripts/anon-chat/acceptance/infrastructure/actor-fixture-provisioner.cjs send Auth registration usernames. Profile account-lifecycle.cjs does too. A literal route scan of local Home Feed 7a2df02, Knowledge 24ef616, Curation f40423d and Oversight e499943 did not establish further direct use. Dynamic paths, hosted configuration and shipping frontend remain unverified. Review those before removal. Historical SYNC.md describes signup and login imports. Prevent upstream sync from restoring retired routes.

Require a verified session, pre-mapping setup reads, denial of ordinary reads before mapping, independent IDs, distinct Auth and Profile names, readback, retry, collision and lifecycle checks. Also test production-compatible DTOs, registration without username, provider login, recovery, contact display and deletion before dropping Auth columns. Roll back application changes before schema removal if any required consumer fails. After schema removal use a tested forward repair or restore only a verified recovery point.

## Additional integration gates
- Chat scripts/anon-chat/acceptance/infrastructure/auth-runtime-role-provisioner.cjs grants column-specific permissions to the legacy Auth profile fields. Remove those grants in coordination with the Profile installer and forward migration.
- Check Community apps/community-service/test/{lifecycle-registered,up6b-membership}.cjs, apps/messaging-service/test/{up43e,up43er-run}.cjs and apps/realtime-service/test/lifecycle-registered.cjs. Keep locally generated fixture names for Profile where needed. Remove them from Auth registration when its DTO changes.
- No explicit AUTH_PROFILE_CANONICAL_AUTH_MODE setting was found in Profile's tracked deployment, deployments, k8s or Terraform sources. External configuration was not inspected. Validate the selected mode, service audience, scope, key provisioning, lifecycle delivery and internal endpoint before any rollout. Never enable the local-only mode in production.
- For local verification, build both applications and invoke node scripts/up-local/account-lifecycle.cjs <absolute-auth-service> <absolute-auth-repository> core and repeat with smoke from the Profile checkout. The launcher can use UP_AUTH_DIST and UP_PROFILE_DIST as absolute build directories. The launcher creates disposable databases and requires the shared benchmark reservation to be free.
