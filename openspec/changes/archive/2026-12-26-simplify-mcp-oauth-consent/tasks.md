# Tasks

## 1. Persist the OAuth workspace rule

- [x] 1.1 Add the constrained flag in `console-api/store.ts` and expose it through `ClientAccess` and the console API. Test migrations from populated databases, restart, legacy review state, delegated clients and empty individual policies.
- [x] 1.2 Add the fixed-scope approval transaction and clear the rule on individual policy replacement. Extend `client-access.test.ts` to verify revision changes, reapproval cleanup, cache invalidation, empty-list removal and rejection of attempts to enable the rule through ordinary policy edits.
- [x] 1.3 Update both `docs/deploy/client-access` guides with the response field, scope transitions and backup/rollback procedure. Compare the examples against tested API responses.

## 2. Enforce the rule across Gateway operations

- [x] 2.1 Centralize policy matching in `client-policy.ts`. Cover exact `default`, case differences, unknown operations, empty policies and independent explicit rights in `client-policy.test.ts`.
- [x] 2.2 Update `client-authorization.ts` for live Engine discovery, method visibility, status filtering, grants, direct and wrapped calls, and process ownership. Test device additions and removals, hidden workspaces, absent or newly advertised `default`, execution disabled locally and unauthorized process access.
- [x] 2.3 Reuse scoped visibility in `console-api/client-access.ts` and `credential-policy.ts`. Test that eligible devices allow explicit assignments while unassigned skills and credentials remain unavailable and removed access invalidates affected assignments.
- [x] 2.4 Document these boundaries in both client-access guides. Verify examples distinguish the automatic scope from individual and global policies and explain Engine limits.

## 3. Simplify the OAuth approval page

- [x] 3.1 Add enabled-admin lookup to `console-api/users.ts` and bind approver mode to the pending request in `oauth.ts`. Test sole and multiple admins, viewers, disabled accounts, missing usernames and an administrator change during approval.
- [x] 3.2 Replace the picker, parser and Gateway registry callback with fixed-scope approval. Update `oauth.test.ts` helpers and verify password-only approval, stale form rejection, deny, PKCE, Origin, audit, shared rate limits, TOTP and one-time recovery codes.
- [x] 3.3 Update `oauth-messages.ts` and consent rendering in both languages. Test localized summaries, execution and reapproval warnings, conditional fields and error rendering without resource inputs even for empty or large registries.
- [x] 3.4 Rewrite the OAuth setup steps in `docs/deploy/mcp.md` and `mcp_cn.md`. Check both against the rendered forms and remove obsolete selection instructions from related client-access guidance.

## 4. Show and restrict access in the console

- [x] 4.1 Update `AccessClients.tsx` and both translation catalogs. Test the automatic rule label, replacement warning, cancel, restricted save, empty save, recent authentication, revocation and read-only controls.
- [x] 4.2 Update `Skills.tsx` eligibility and verify with console tests that a newly registered device permits a separate assignment without granting any skill automatically.
- [x] 4.3 Update both console guides with the Clients editing behavior. Check that the documented steps match the localized controls and explain when future devices stop being included.

## 5. Verify integration

- [x] 5.1 Exercise the OAuth-to-HTTP-MCP flow with online, offline and later registered Engines using one token. Assert filtered discovery, successful file read/write and allowed execution, denied non-default access, and loss of access after device removal.
- [x] 5.2 Verify approval, restriction during an idle or active session, refresh, restart, explicit reapproval and revocation together. Assert old grants and pending codes cannot restore superseded access and unrelated clients retain their sessions.
- [x] 5.3 Run `npm test --prefix packages/reach-rpc`, `npm test --prefix packages/gateway-console`, `npm run build --prefix packages/gateway-console` and `openspec validate simplify-mcp-oauth-consent --strict`. Confirm all pass.
