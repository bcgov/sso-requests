# APS-5235 sandbox P2P mapping cutover

This draft changes only the sandbox P2P environment labels: non-production
maps to `bct`, production to `bc`. CSS production already uses these labels and
is unchanged. CSS issuer/client IDs and APS endpoint configuration are unchanged.
Both new runtime stacks reside in APS development; they do not reuse APStst or
any production runtime.

Do not merge/deploy this cutover change with the additive infrastructure stage.
First provision and validate the new APS development BCT/BC instances and
APS-5197 issuer-specific token exchange. Keep the old mapping active while
validating with separate test fixtures.

Before cutover, inventory existing Portal configuration and CSS saved access
selections/drafts, including APStst references. Prepare a separately reviewed
datafix to move existing configuration to the agreed BCT target while preserving
organization/subsystem, CSS integration and OAuth client IDs. Reconcile any
production-tab/APStst selections explicitly. This PR includes no migration.

Coordinate the datafix and mapping activation while preventing writes using
mixed mappings. CSS callbacks and Portal submissions carry complete access
snapshots: omitted environments can revoke access and unknown environments are
rejected. Validate saved selections, both tabs, onboarding, grant/revoke flows
and reconciliation after cutover before reopening changes. Retain the legacy
stack until validation succeeds and its separate teardown is approved.

The existing `form-p2p.test.tsx` suite covers both environment tabs, literal
BCT/BC mapping and full payload preservation. Database-backed regressions in
`jest-api/32.p2p-api.test.ts` explicitly accept `bct` for DEV/TEST and `bc` for
PROD, and reject retired `apsdev`, retired `apstst`, unknown and missing IDs.
These suites pass locally against an isolated PostgreSQL test database; the
normal CI and end-to-end rollout checks remain required before release.
