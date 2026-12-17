import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type {
  EmployeeRecord,
  SavedRecommendationRecord,
  UploadSnapshot,
  WorkforceSettings,
} from '../../types/workforce';
import { db, handleFirestoreError, OperationType } from './client';

const CHUNK_SIZE = 150;
const ADMIN_EMAIL = 'oletumartha59@gmail.com';

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned || `id_${Date.now()}`;
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

export async function saveSnapshotToFirestore(
  uid: string,
  snapshot: UploadSnapshot,
  email?: string | null
): Promise<void> {
  if (snapshot.isDemo) return;
  const snapshotId = sanitizeId(snapshot.id);
  const snapshotPath = `site_snapshots/${snapshotId}`;
  const isOwnerAdmin = email?.toLowerCase() === ADMIN_EMAIL;

  const employees = snapshot.employees;
  const chunks: EmployeeRecord[][] = [];
  for (let i = 0; i < employees.length; i += CHUNK_SIZE) {
    chunks.push(employees.slice(i, i + CHUNK_SIZE));
  }
  if (chunks.length === 0) return;

  const safeFileName = snapshot.fileName.slice(0, 240) || 'Workforce Upload';
  const safeUploadedAt = (snapshot.uploadedAt || new Date().toISOString()).slice(0, 64);
  const safeScaleMax = Math.max(1, Math.min(1000, Number(snapshot.engagementScaleMax || 10)));
  const safeLatestUpdated =
    (snapshot.latestLastUpdated || new Date().toISOString().slice(0, 10)).slice(0, 32) ||
    new Date().toISOString().slice(0, 10);

  const mutableParentFields = stripUndefined({
    fileName: safeFileName,
    uploadedAt: safeUploadedAt,
    rowCount: employees.length,
    chunkCount: chunks.length,
    engagementScaleMax: safeScaleMax,
    latestLastUpdated: safeLatestUpdated,
    dataQualityReport: snapshot.dataQualityReport,
    columnMapping: snapshot.columnMapping ?? {},
  });

  // Step 1: Write parent snapshot doc first so Master Gate rules on chunks see the parent
  let alreadyExists = false;
  try {
    const snapRef = doc(db, 'site_snapshots', snapshotId);
    if (isOwnerAdmin) {
      const existingSnap = await getDoc(snapRef);
      alreadyExists = existingSnap.exists();
    } else {
      const existingList = await getDocs(
        query(collection(db, 'site_snapshots'), where('ownerUid', '==', uid), limit(12))
      );
      alreadyExists = existingList.docs.some((d) => d.id === snapshotId);
    }

    if (alreadyExists) {
      await updateDoc(snapRef, {
        ...mutableParentFields,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(snapRef, {
        id: snapshotId,
        ownerUid: uid,
        ...mutableParentFields,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, snapshotPath);
  }

  // Determine which chunk docs already exist so we update existing chunks cleanly and create new ones
  const existingChunkIds = new Set<string>();
  if (alreadyExists) {
    try {
      const chunksQ = isOwnerAdmin
        ? query(collection(db, 'site_snapshots', snapshotId, 'chunks'), limit(1000))
        : query(
            collection(db, 'site_snapshots', snapshotId, 'chunks'),
            where('ownerUid', '==', uid),
            limit(1000)
          );
      const existingChunks = await getDocs(chunksQ);
      existingChunks.forEach((d) => existingChunkIds.add(d.id));
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `${snapshotPath}/chunks`);
    }
  }

  // Step 2: Write employee chunks (batched up to 200 ops per batch)
  for (let batchStart = 0; batchStart < chunks.length; batchStart += 200) {
    const batch = writeBatch(db);
    const slice = chunks.slice(batchStart, batchStart + 200);
    slice.forEach((empSlice, offset) => {
      const chunkIdx = batchStart + offset;
      const chunkId = `chunk_${chunkIdx}`;
      const chunkRef = doc(db, 'site_snapshots', snapshotId, 'chunks', chunkId);
      const cleanedEmployees = stripUndefined(empSlice);
      if (existingChunkIds.has(chunkId)) {
        batch.update(chunkRef, {
          employees: cleanedEmployees,
        });
      } else {
        batch.set(chunkRef, {
          snapshotId,
          ownerUid: uid,
          chunkIndex: chunkIdx,
          employees: cleanedEmployees,
          createdAt: serverTimestamp(),
        });
      }
    });
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `${snapshotPath}/chunks`);
    }
  }

  // Step 3: Update active pointer in site_config/active
  await saveActiveSnapshotPointerInFirestore(uid, snapshotId, email);
}

export async function saveActiveSnapshotPointerInFirestore(
  uid: string,
  snapshotId: string,
  email?: string | null
): Promise<void> {
  const safeId = sanitizeId(snapshotId);
  const configRef = doc(db, 'site_config', 'active');
  const path = 'site_config/active';
  const isOwnerAdmin = email?.toLowerCase() === ADMIN_EMAIL;

  try {
    let exists = false;
    if (isOwnerAdmin) {
      const existing = await getDoc(configRef);
      exists = existing.exists();
    } else {
      const existingList = await getDocs(
        query(collection(db, 'site_config'), where('ownerUid', '==', uid), limit(1))
      );
      exists = existingList.docs.some((d) => d.id === 'active');
    }

    if (exists) {
      await updateDoc(configRef, {
        activeSnapshotId: safeId,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(configRef, {
        id: 'active',
        ownerUid: uid,
        activeSnapshotId: safeId,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function loadSnapshotsFromFirestore(
  uid: string,
  email?: string | null
): Promise<{
  snapshots: UploadSnapshot[];
  activeSnapshotId: string | null;
}> {
  const isOwnerAdmin = email?.toLowerCase() === ADMIN_EMAIL;

  let activeSnapshotId: string | null = null;
  try {
    if (isOwnerAdmin) {
      const configSnap = await getDoc(doc(db, 'site_config', 'active'));
      if (configSnap.exists()) {
        activeSnapshotId = String(configSnap.data().activeSnapshotId ?? '');
      }
    } else {
      const configList = await getDocs(
        query(collection(db, 'site_config'), where('ownerUid', '==', uid), limit(1))
      );
      if (!configList.empty) {
        activeSnapshotId = String(configList.docs[0].data().activeSnapshotId ?? '');
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'site_config/active');
  }

  const snapDocs: Array<Record<string, unknown> & { ownerUid: string }> = [];
  try {
    const snapsQuery = isOwnerAdmin
      ? query(collection(db, 'site_snapshots'), limit(12))
      : query(collection(db, 'site_snapshots'), where('ownerUid', '==', uid), limit(12));
    const res = await getDocs(snapsQuery);
    res.forEach((d) => {
      snapDocs.push(d.data() as Record<string, unknown> & { ownerUid: string });
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'site_snapshots');
  }

  if (snapDocs.length === 0) {
    return { snapshots: [], activeSnapshotId: null };
  }

  // Sort descending by uploadedAt
  snapDocs.sort((a, b) => String(b.uploadedAt ?? '').localeCompare(String(a.uploadedAt ?? '')));

  const snapshots: UploadSnapshot[] = [];
  for (const meta of snapDocs.slice(0, 12)) {
    const snapId = sanitizeId(String(meta.id));
    const chunksPath = `site_snapshots/${snapId}/chunks`;
    const chunkList: Array<{ chunkIndex: number; employees: EmployeeRecord[] }> = [];
    try {
      const chunksQ = isOwnerAdmin
        ? query(collection(db, 'site_snapshots', snapId, 'chunks'), limit(1000))
        : query(
            collection(db, 'site_snapshots', snapId, 'chunks'),
            where('ownerUid', '==', uid),
            limit(1000)
          );
      const chunkRes = await getDocs(chunksQ);
      chunkRes.forEach((cd) => {
        const data = cd.data() as { chunkIndex: number; employees: EmployeeRecord[] };
        chunkList.push(data);
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, chunksPath);
    }

    chunkList.sort((a, b) => a.chunkIndex - b.chunkIndex);
    const employees = chunkList.flatMap((c) => c.employees);

    if (employees.length > 0) {
      snapshots.push({
        id: snapId,
        fileName: String(meta.fileName ?? 'Saved Dataset'),
        uploadedAt: String(meta.uploadedAt ?? new Date().toISOString()),
        rowCount: employees.length,
        isDemo: false,
        engagementScaleMax: Number(meta.engagementScaleMax ?? 10),
        latestLastUpdated: String(meta.latestLastUpdated ?? ''),
        dataQualityReport: meta.dataQualityReport as UploadSnapshot['dataQualityReport'],
        columnMapping: (meta.columnMapping as Record<string, string>) ?? {},
        employees,
      });
    }
  }

  return {
    snapshots,
    activeSnapshotId:
      activeSnapshotId && snapshots.some((s) => s.id === activeSnapshotId)
        ? activeSnapshotId
        : snapshots[0]?.id ?? null,
  };
}

export async function saveSettingsToFirestore(
  uid: string,
  settings: WorkforceSettings,
  email?: string | null
): Promise<void> {
  const ref = doc(db, 'site_settings', 'default');
  const isOwnerAdmin = email?.toLowerCase() === ADMIN_EMAIL;
  try {
    const cleanSettings = stripUndefined(settings);
    let exists = false;
    if (isOwnerAdmin) {
      const existing = await getDoc(ref);
      exists = existing.exists();
    } else {
      const existingList = await getDocs(
        query(collection(db, 'site_settings'), where('ownerUid', '==', uid), limit(1))
      );
      exists = existingList.docs.some((d) => d.id === 'default');
    }

    if (exists) {
      await updateDoc(ref, {
        settings: cleanSettings,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        id: 'default',
        ownerUid: uid,
        settings: cleanSettings,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'site_settings/default');
  }
}

export async function loadSettingsFromFirestore(
  uid: string,
  email?: string | null
): Promise<WorkforceSettings | null> {
  const isOwnerAdmin = email?.toLowerCase() === ADMIN_EMAIL;
  try {
    if (isOwnerAdmin) {
      const d = await getDoc(doc(db, 'site_settings', 'default'));
      if (d.exists()) return (d.data().settings as WorkforceSettings) ?? null;
      return null;
    }
    const q = query(collection(db, 'site_settings'), where('ownerUid', '==', uid), limit(1));
    const snap = await getDocs(q);
    if (snap.empty) return null;
    return (snap.docs[0].data().settings as WorkforceSettings) ?? null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'site_settings');
  }
}

export async function saveRecommendationToFirestore(
  uid: string,
  rec: SavedRecommendationRecord,
  email?: string | null
): Promise<void> {
  const recId = sanitizeId(rec.id);
  const ref = doc(db, 'site_recommendations', recId);
  const isOwnerAdmin = email?.toLowerCase() === ADMIN_EMAIL;
  try {
    let exists = false;
    if (isOwnerAdmin) {
      const existing = await getDoc(ref);
      exists = existing.exists();
    } else {
      const existingList = await getDocs(
        query(collection(db, 'site_recommendations'), where('ownerUid', '==', uid), limit(50))
      );
      exists = existingList.docs.some((d) => d.id === recId);
    }

    if (exists) {
      await updateDoc(ref, {
        source: rec.source,
        plan: stripUndefined(rec.plan),
        actionStatuses: stripUndefined(rec.actionStatuses),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        id: recId,
        ownerUid: uid,
        scopeKey: (rec.scopeKey || 'company').slice(0, 128),
        snapshotId: sanitizeId(rec.snapshotId || 'snapshot'),
        source: rec.source,
        plan: stripUndefined(rec.plan),
        actionStatuses: stripUndefined(rec.actionStatuses),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `site_recommendations/${recId}`);
  }
}

export async function loadRecommendationsFromFirestore(
  uid: string,
  email?: string | null
): Promise<SavedRecommendationRecord[]> {
  const isOwnerAdmin = email?.toLowerCase() === ADMIN_EMAIL;
  try {
    const q = isOwnerAdmin
      ? query(collection(db, 'site_recommendations'), limit(50))
      : query(collection(db, 'site_recommendations'), where('ownerUid', '==', uid), limit(50));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: String(data.id ?? d.id),
        scopeKey: String(data.scopeKey ?? 'company'),
        snapshotId: String(data.snapshotId ?? ''),
        createdAt: new Date().toISOString(),
        source: (data.source as SavedRecommendationRecord['source']) ?? 'playbook_fallback',
        plan: data.plan as SavedRecommendationRecord['plan'],
        actionStatuses: (data.actionStatuses as SavedRecommendationRecord['actionStatuses']) ?? {},
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'site_recommendations');
  }
}
