# Auth and User Profile ownership

Use Auth for credentials, verification, sessions, account status, recovery, terms and declared age. Use the separate User Profile service for public identity, visibility, avatar handling and follows. Route by the operation and service host. A path containing the word profile can still be an account policy endpoint.

| Operation | Service | Contract |
| --- | --- | --- |
| Register | Auth | `POST /auth/register` accepts an optional deprecated username as a transient password-strength hint. It reserves nothing. |
| Read principal | Auth | `GET /auth/me` identifies the account. |
| Accept terms | Auth | `PATCH /profile/policy/accept` is an authenticated account operation. |
| Check setup | User Profile | `GET /api/v1/profile/setup/status` resolves the Auth subject mapping. |
| Check handle | User Profile | `GET /api/v1/profile/setup/check/{handle}` is advisory. |
| Create profile | User Profile | `POST /api/v1/profile` reserves the handle and creates the mapping. |
| Read and edit | User Profile | `GET` and `PATCH /api/v1/profile/{handle}` use Profile authorization and edit rules. |

Pass the verified bearer to Profile and respect its authorization result. An Auth subject, a Profile ID and a Home account ID can differ. Never merge records by matching handles, email or UUID format.

Auth no longer serves the eight profile and username operations documented in [R3](R3-handoff.md). Do not restore them through flags or historical rollout scripts. Legacy Login's protected `/profile` handler reads account ID and email only. Keep contact projections subject to Profile authorization. Anonymous Chat requires bilateral consent, Auth disclosure authorization and a successful Profile projection. Never substitute an account email or a legacy Auth column.

The two Auth Prisma clients still omit the nine legacy fields. Physical retirement needs a separately reviewed migration, client regeneration and qualification of current and historical consumers. Historical events, policies, migrations and retained records remain subject to their original obligations. R5A makes no database changes.
