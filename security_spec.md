# Security Specification — Hay Recruitment Workforce AI Central

## 1. Data Invariants
1. Default-deny catch-all (`match /{document=**} { allow read, write: if false; }`) denies all unmapped paths.
2. Only verified authenticated users (`request.auth != null && request.auth.token.email_verified == true`) who are either the document owner (`ownerUid == request.auth.uid`) or the designated site administrator (`oletumartha59@gmail.com` verified email or `/admins/$(request.auth.uid)`) may read, list, create, or update HR workforce documents.
3. No unauthenticated or blanket `isSignedIn()` reads are permitted on PII-bearing collections (`site_snapshots`, `chunks`, `site_config`, `site_settings`, `site_recommendations`).
4. Subcollection `site_snapshots/{snapshotId}/chunks/{chunkId}` enforces the Master Gate via `get()` on its parent `site_snapshots/{snapshotId}` document for single-doc reads/writes, and restricts `list` queries via `resource.data.ownerUid == request.auth.uid || isAdmin()`.
5. Every `create` validates exact required and allowed keys (`hasAll` + `hasOnly`), string length bounds, ID regex (`^[a-zA-Z0-9_\-]+$`), chunk array size (`1 <= size <= 150` with `employees[0] is map`), and server timestamps (`request.time`).
6. Every `update` validates the entity schema first, enforces immutable `ownerUid` and `createdAt`, enforces `updatedAt == request.time`, and restricts modified keys via `affectedKeys().hasOnly(...)`.

## 2. The "Dirty Dozen" Rejected Payloads
1. Unauthenticated `get` on `/site_snapshots/snap_1` -> `PERMISSION_DENIED`.
2. Signed-in user with `email_verified == false` attempting `create` on `/site_snapshots/snap_1` -> `PERMISSION_DENIED`.
3. Non-owner verified user (`uid: other`) attempting `list` or `get` on `/site_snapshots/snap_1` (`ownerUid: owner_1`) -> `PERMISSION_DENIED`.
4. Identity spoofing: user `uid_a` setting `ownerUid: "uid_b"` during `create` -> `PERMISSION_DENIED`.
5. Shadow field injection: `create` on `/site_config/active` with unexpected field `isAdmin: true` -> `PERMISSION_DENIED`.
6. Resource/ID poisoning: document ID containing 1,500 characters or invalid symbols (`../etc`) -> `PERMISSION_DENIED`.
7.Oversized string field: `fileName` > 240 chars -> `PERMISSION_DENIED`.
8. Unbounded chunk array: `employees` array with > 150 entries or non-map element `[123]` -> `PERMISSION_DENIED`.
9. Timestamp spoofing: `create` with client-backdated `createdAt` (`!= request.time`) -> `PERMISSION_DENIED`.
10. Immutable owner hijack: `update` changing `ownerUid` or `createdAt` -> `PERMISSION_DENIED`.
11. Orphaned chunk write: `create` on `/site_snapshots/nonexistent/chunks/chunk_0` -> `PERMISSION_DENIED`.
12. Privilege escalation: user attempting to write `/admins/{uid}` directly -> `PERMISSION_DENIED`.
