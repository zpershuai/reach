# Design

## Context

`OAuthServer.consent` builds a capped form from the registry callback in `gateway.ts`. The decision handler validates submitted resource rows and `ClientAccess.approveOAuth` rejects an empty list. Preselecting boxes would retain the cap, require a device inventory and miss devices registered later. The existing policy model supports individual rows and a legacy global flag. That flag also exposes other workspaces and skills.

## Goals / Non-Goals

- Keep the form and persisted rule independent of device count and availability. Make the same decision at discovery, grant issuance and dispatch.
- Keep console sign-in, delegated token creation, Engine workspace configuration and the OAuth protocol unchanged. The password stays on the Gateway approval page. No agent receives the administrator password.

## Decisions

### Identify the approver on the Gateway

Query at most two enabled admins in `UserStore`. Exclude disabled admins and viewers. With one, omit the username field and resolve the account server-side. With several, require the username and verify only that account. Trying a password against every account would be ambiguous and expensive. With no eligible account, block approval.

Bind the form version and the single-admin identity or multiple-admin mode to the existing signed pending request. Use an opaque binding for the sole account to avoid publishing its name. Recheck eligibility on POST and after asynchronous verification. If the sole account or mode changed, require a fresh form. Preserve `ConsoleAuth.verifyAccount` with the admin role check, shared limits, current password checks and audit identity. A sole admin without TOTP sees just the password input. Show the factor input for an enrolled sole admin and allow it for named admins. Keep the existing missing-factor prompt, recovery codes and replay checks.

### Approve a fixed scope

Remove the resource callback, row limit, field generation and selection parser. Render the application, callback host, current and future device scope, execution warning and Approve/Deny actions in both locales. Explain that reapproval replaces prior permissions. Reject obsolete signed forms and submitted `permission.*` selections without changing policy. This prevents a previously narrow selection from being interpreted as broader consent. Bind the code to the new policy revision only after successful approval.

### Store one OAuth rule and evaluate it on use

Add a constrained `all_engines_default` flag on `client_principals`, initially false and valid only for non-global OAuth identities. Expose it as `allEnginesDefault` on the cached client and console response. Keep explicit rows empty in this mode. An empty list alone still denies access. A dedicated flag preserves strict resource parsing and avoids wildcard strings or per-device synchronization.

In `client-policy.ts` centralize effective Engine visibility, operation checks and exact workspace matching. Apply them in `ClientAuthorization` to the live registry, tool discovery, status, grants, direct and wrapped RPCs, and owned process lists and controls. Never cache an expanded registry in the principal. Only registered Engines can be targeted. Intersect reported workspace metadata with `default` and respect local execution capability. Never synthesize a workspace or redirect to another root. Reuse Engine visibility for explicit skill and credential assignments in the server and console. Keep all separate assignment and approval checks.

### Make changes to authority explicit

Use the existing approval transaction to replace old rows and legacy flags, clear skill and credential assignments and advance the revision on reapproval. Keep existing invalidation listeners for grants, work and MCP ownership. Refresh reads the current policy. In Clients, display the rule and explain that saving an individual list replaces it. Clearing the flag and writing the list, including an empty list, happen in one policy transaction. Preserve recent reauthentication and existing cleanup for removed access. Only a fresh OAuth approval can restore the automatic rule.

## Risks / Trade-offs

- Future devices automatically expose `default` and scripts run with the Engine account's privileges → disclose both before approval, retain local execution controls and offer immediate restriction or revocation.
- A previously restricted app could regain broader access on reapproval → show the replacement warning and preserve prior policy on cancel, failure, upgrade and refresh.
- Consumers that only inspect explicit rows may hide valid actions or mislabel clients → exercise discovery, assignments, console rendering and policy replacement with zero stored rows.

## Migration Plan

1. Before rollout, save a consistent private database backup using the existing operator procedure. Release the Gateway and matching console together. Apply the additive migration without changing existing explicit, revoked or legacy policies.
2. Verify an existing restricted app retains its scope, then approve a test app and check a later device, local execution limits, manual restriction and revocation.
3. For rollback, stop writes and restore the matching pre-upgrade database and binaries together. Reconcile subsequent revocations and policy reductions before reopening access. Changes made after the snapshot are absent from the restored database.
