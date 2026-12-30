# @braedonsaunders/appkit-storage

## 3.1.1

### Patch Changes

- baa7aa8: Storage readiness works with S3 servers that have no bucket lifecycle API. Expiry of pending and transient objects is then up to the storage operator.

## 3.1.0

### Minor Changes

- 137640a: Add bounded-memory streaming multipart uploads with cancellation and cleanup.

### Patch Changes

- b85ecc9: Allow callers to cancel object deletion requests.

## 3.0.0

### Patch Changes

- Updated dependencies [c99bcaf]
  - @braedonsaunders/appkit-ui@0.4.0

## 2.0.0

### Patch Changes

- Updated dependencies [22722ea]
  - @braedonsaunders/appkit-ui@0.3.0

## 1.0.1

### Patch Changes

- 2335b78: Use Node's native HTTP transport for private-bucket readiness probes so S3-compatible ingress endpoints that stall Undici fetches can still be verified without waiting for a response body.

## 1.0.0

### Patch Changes

- Updated dependencies [22e968a]
- Updated dependencies [9f04661]
  - @braedonsaunders/appkit-ui@0.2.0

## 0.2.0

### Minor Changes

- 1319bfb: Add tenant-owned object keys, multipart upload, byte ranges, streaming downloads,
  verified promotion, lifecycle tags, rich metadata, existence checks, safe
  existing-object presigning, and idempotent private-bucket readiness enforcement.
  The generic `@braedonsaunders/appkit-storage/env` entry supplies a strict portable environment
  contract without application-specific defaults or credentials.

### Patch Changes

- 3ab6056: Build every package as compiled ESM with declarations and clean publish
  metadata, verify packed artifacts in fresh Node/React/Next consumers, add the
  `create-appkit` CLI, and automate version PRs and npm publication with
  Changesets.
- Updated dependencies [3ab6056]
- Updated dependencies [1319bfb]
  - @braedonsaunders/appkit-ui@0.1.1
