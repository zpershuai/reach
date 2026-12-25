# Reach deployment and release

English | [简体中文](README_cn.md)

[Installation](../docs/deploy/README.md) · [Component releases](../docs/dev/releases.md) · [Operations](../docs/deploy/operations.md)

| Source | Destination | Gate |
| --- | --- | --- |
| Pinned `develop` commit | Staging with `REACH_ENV=pre` | Build, install on an isolated instance and test synthetic approvals |
| PR from `develop` to `main` | Release source | Review the diff and pass staging acceptance and PR checks |
| Component tags on `main` | Production with `REACH_ENV=online` | Scan, approve each candidate, verify downloads and roll out gradually |

[GitHub Actions](../.github/workflows/) verifies branch pushes and merges. Operators deploy from a private environment. Run these commands from the repository root.

## 1. Isolate environments

Use distinct origins, proxy ports, Compose projects, image tags, data directories, update queues, device registries, tokens and signing keys. Keep configuration, backups and reports outside the repository or in a private `.reach/` directory. Keep these directories out of CI.

[compose.yaml](compose.yaml) preserves existing defaults. Prepare a separate staging installation and change the image tag, port and mounts explicitly. A new project name alone leaves the same port and image. Set `REACH_PUBLIC_ORIGIN` and `REACH_ENV` in each installation's `gateway.env`. Production defaults to `REACH_DATA_DIR/reach.db`. Staging uses `REACH_DATA_DIR/pre/reach.db`. Never mount production storage on staging.

## 2. Verify develop

Use the [pinned toolchain](../scripts/toolchain.json), a clean working tree and separate build directories. Record the commit.

```bash
git rev-parse HEAD
npm ci --ignore-scripts
npm --prefix packages/reach-rpc ci --ignore-scripts
npm run verify
bash scripts/verify-packaging.sh
```

Linux x64 packaging requires Docker, musl-tools and the Rust musl target. It exercises the [Vault build](workflows/package-vault.sh). Build a private device bundle separately from the same trusted commit when needed.

```bash
mkdir -p .reach
bash deploy/workflows/package-vault.sh .reach/device-bundle
(cd .reach/device-bundle && sha256sum -c SHA256SUMS)
```

Retain the outer checksum, verify after transfer, unpack into an empty directory and check the inner manifest. The bundle contains Vault, a synthetic consumer, the browser host and the removal tool. The standard Engine stays separate. The browser targets an example origin by default. Follow the [credential protocol](../docs/reference/protocol.md) to pin a target privately at build time, regenerate the extension and check assignment fingerprints. Keep real credentials disabled during testing.

Follow the [component build steps](../docs/dev/releases.md) with a staging-only image tag and Engine. Verify digests, replace services in the staging project and preserve data and keys. Update the synthetic consumer registration and assignment digest.

```bash
bash deploy/workflows/smoke.sh https://pre.example.com
```

With a staging MCP identity, check device and workspace visibility, read access and cross-environment denial. Exercise cancellation, denial, one-use approval, concurrent calls and replay rejection with synthetic data. Confirm production stayed unchanged. Retest after code changes.

## 3. Merge and publish

Require Linux, macOS and packaging checks from [Verify Reach](../.github/workflows/verify.yml). To rehearse builds, manually dispatch [Release Reach component](../.github/workflows/release.yml) with a matching component version and unique `-ci.N` suffix. Manual runs cannot publish.

After merge, check the main commit and versions. Create fresh `gateway-vX.Y.Z` and `engine-vX.Y.Z` tags only for changed components. Never move tags. A maintainer reviews each commit, scan, digest and asset set before approving `public-release`. Independently verify downloads and image provenance using the [release procedure](../docs/dev/releases.md).

## 4. Roll out and recover

Verify the new Gateway with a previous Engine in isolation. Retain the old image, configuration and keys. Pause writes, then take the final backup and rehearse the migration. Supply the database file, a new private backup directory and the candidate Gateway dist directory.

```bash
node deploy/workflows/check-migration.mjs "$SOURCE_DB" "$NEW_BACKUP_DIR" "$GATEWAY_DIST"
```

SQLite backup includes committed WAL data. The script checks integrity and foreign keys and migrates only a disposable copy. Stop on failure. Verify restoration, then upgrade Gateway first and leave credential assignments empty.

```bash
bash deploy/workflows/smoke.sh https://gateway.example.com
```

Verify an existing MCP read from an authorized older device. Check errors and restarts. Upgrade one controlled device, opt it in separately and verify before expanding.

On health, access, isolation or read failures, halt the rollout, withdraw new assignments and pause writes. Preserve failed state. Restore the previous image, configuration, keys and matching snapshot. Restore the database into an empty directory with original ownership and modes, without newer WAL or SHM files. A v7 Gateway cannot open v8. Reconcile writes after the snapshot and repeat acceptance before reopening traffic.
