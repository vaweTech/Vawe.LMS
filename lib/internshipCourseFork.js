import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  updateDoc,
} from "firebase/firestore";
import { mcqDb } from "@/lib/firebaseMCQs";
import {
  collection as mcqCollection,
  addDoc as mcqAddDoc,
  getDocs as mcqGetDocs,
} from "firebase/firestore";

function ids(value) {
  return Array.isArray(value) ? value.map(String) : [];
}

export function isInternshipCourseVisibleToBatch(course, batchId) {
  if (!course) return false;
  const only = ids(course.batchIds);
  if (only.length > 0) return !!batchId && only.includes(String(batchId));
  return !batchId || !ids(course.hiddenForBatchIds).includes(String(batchId));
}

export async function forkInternshipCourseForBatch(
  db,
  { internshipId, courseId, batchId, batchName, userId }
) {
  const sourceRef = doc(db, "internships", internshipId, "courses", courseId);
  const sourceSnap = await getDoc(sourceRef);
  if (!sourceSnap.exists()) throw new Error("Internship course not found.");

  const source = sourceSnap.data() || {};
  if (ids(source.batchIds).length > 0) {
    throw new Error("This course is already a batch copy.");
  }
  if (ids(source.hiddenForBatchIds).includes(String(batchId))) {
    throw new Error("This batch already has its own copy of this course.");
  }

  const copyRef = await addDoc(collection(db, "internships", internshipId, "courses"), {
    ...source,
    hiddenForBatchIds: [],
    batchIds: [String(batchId)],
    forkedFromCourseId: courseId,
    forkedForBatchName: batchName || batchId,
    forkedAt: new Date().toISOString(),
    forkedBy: userId || null,
  });

  const sourceChapters = await getDocs(
    collection(db, "internships", internshipId, "courses", courseId, "chapters")
  );
  for (const chapter of sourceChapters.docs) {
    await addDoc(
      collection(db, "internships", internshipId, "courses", copyRef.id, "chapters"),
      { ...chapter.data(), copiedFromChapterId: chapter.id }
    );
  }

  const sourceMaterials = await getDocs(
    collection(db, "internships", internshipId, "courses", courseId, "referenceMaterials")
  ).catch(() => ({ docs: [] }));
  for (const material of sourceMaterials.docs) {
    await addDoc(
      collection(db, "internships", internshipId, "courses", copyRef.id, "referenceMaterials"),
      { ...material.data(), copiedFromMaterialId: material.id }
    );
  }

  const assignments = await mcqGetDocs(
    mcqCollection(mcqDb, "copiedcourses", courseId, "assignments")
  );
  for (const assignment of assignments.docs) {
    const { id: sourceAssignmentId, ...data } = { id: assignment.id, ...assignment.data() };
    await mcqAddDoc(
      mcqCollection(mcqDb, "copiedcourses", copyRef.id, "assignments"),
      { ...data, sourceAssignmentId, copiedAt: new Date().toISOString() }
    );
  }

  await updateDoc(sourceRef, { hiddenForBatchIds: arrayUnion(String(batchId)) });
  return copyRef.id;
}

export async function removeInternshipBatchCopy(db, { internshipId, copyCourseId }) {
  const copyRef = doc(db, "internships", internshipId, "courses", copyCourseId);
  const copySnap = await getDoc(copyRef);
  if (!copySnap.exists()) return;
  const copy = copySnap.data() || {};

  const chapters = await getDocs(
    collection(db, "internships", internshipId, "courses", copyCourseId, "chapters")
  );
  for (const chapter of chapters.docs) await deleteDoc(chapter.ref);

  const assignments = await mcqGetDocs(
    mcqCollection(mcqDb, "copiedcourses", copyCourseId, "assignments")
  );
  for (const assignment of assignments.docs) {
    await deleteDoc(assignment.ref);
  }
  await deleteDoc(copyRef);

  if (copy.forkedFromCourseId) {
    for (const batchId of ids(copy.batchIds)) {
      await updateDoc(
        doc(db, "internships", internshipId, "courses", copy.forkedFromCourseId),
        { hiddenForBatchIds: arrayRemove(batchId) }
      ).catch(() => {});
    }
  }
}
