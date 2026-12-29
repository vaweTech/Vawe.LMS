"use client";
import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import Papa from "papaparse";
import readXlsxFile from "read-excel-file";
import { auth, db, firestoreHelpers } from "../../../../../lib/firebase";
import { mcqDb } from "../../../../../lib/firebaseMCQs";
import {
  collection as mcqCollection,
  getDocs as mcqGetDocs,
  doc as mcqDoc,
  updateDoc as mcqUpdateDoc,
  deleteDoc as mcqDeleteDoc,
  addDoc as mcqAddDoc,
} from "firebase/firestore";
import { signOut } from "firebase/auth";
import { useAdminAccess } from "../../../AdminAccessContext";
import { forkCourseForBatch, removeBatchCopy } from "@/lib/crtCourseFork";
import {
  enrichCrtCoursesWithSubjectType,
  resolveCourseIsNonTechnical,
} from "@/lib/crtCourseSubjectType";
import {
  sortChaptersByOrder,
  chaptersNeedRenumbering,
  buildChapterOrderRemap,
  renumberChaptersSequential,
  remapProgressTestsAfterDayDelete,
  remapProgressTestsByOrderMap,
  healProgressTestTitles,
} from "@/lib/crtChapterOrder";

function getRowField(row, names) {
  if (!row || typeof row !== "object") return "";
  const entries = Object.entries(row);
  for (const name of names) {
    const target = String(name).toLowerCase().trim();
    for (const [key, value] of entries) {
      if (String(key || "").toLowerCase().trim() === target) {
        return value == null ? "" : String(value).trim();
      }
    }
  }
  return "";
}

function normalizeLiveClassLink(chapter) {
  const value =
    chapter?.liveClassLink ??
    chapter?.LiveClassLink ??
    chapter?.liveClassURL ??
    chapter?.liveClassUrl ??
    chapter?.liveClass ??
    "";
  return typeof value === "string" ? value.trim() : "";
}

/** Map answer cell (A-D, 1-4, or option text) to option indices. */
function mapAnswerToIndices(answerCell, options) {
  if (answerCell == null) return [];
  const raw = String(answerCell).trim();
  if (!raw) return [];
  const opts = (options || []).map((o) => String(o ?? "").trim());
  const indices = [];

  for (const token of raw.split(/[,;|]+/).map((t) => t.trim()).filter(Boolean)) {
    const upper = token.toUpperCase();
    if (upper === "A") indices.push(0);
    else if (upper === "B") indices.push(1);
    else if (upper === "C") indices.push(2);
    else if (upper === "D") indices.push(3);
    else if (upper === "E") indices.push(4);
    else if (upper === "F") indices.push(5);
    else if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n >= 1 && n <= opts.length) indices.push(n - 1);
      else if (n >= 0 && n < opts.length) indices.push(n);
    } else {
      const byText = opts.findIndex(
        (o) => o.toLowerCase() === token.toLowerCase()
      );
      if (byText >= 0) indices.push(byText);
    }
  }

  return [...new Set(indices.filter((i) => i >= 0 && i < Math.max(opts.length, 4)))];
}

/** Parse CSV/Excel row objects into day-wise MCQ draft questions. */
function parseDayMcqRows(data) {
  const questions = [];
  const errors = [];

  data.forEach((row, index) => {
    const questionText = getRowField(row, [
      "question",
      "questions",
      "title",
      "q",
    ]);
    if (!questionText) {
      return;
    }

    const options = [];
    const optionNames = [
      ["option1", "opt1", "option a", "a", "option_a"],
      ["option2", "opt2", "option b", "b", "option_b"],
      ["option3", "opt3", "option c", "c", "option_c"],
      ["option4", "opt4", "option d", "d", "option_d"],
      ["option5", "opt5", "option e", "e", "option_e"],
      ["option6", "opt6", "option f", "f", "option_f"],
    ];
    for (const names of optionNames) {
      const value = getRowField(row, names);
      if (value) options.push(value);
    }
    while (options.length < 4) options.push("");

    if (options.filter((o) => o.trim()).length < 2) {
      errors.push(`Row ${index + 2}: need at least 2 options for "${questionText.slice(0, 40)}"`);
      return;
    }

    const answerCell = getRowField(row, [
      "answer",
      "answers",
      "correct",
      "correct answer",
      "correct answers",
      "right answer",
    ]);
    const correctAnswers = mapAnswerToIndices(answerCell, options);
    if (correctAnswers.length === 0) {
      errors.push(
        `Row ${index + 2}: no valid answer for "${questionText.slice(0, 40)}" (use A-D, 1-4, or option text)`
      );
    }

    const description = getRowField(row, ["description", "desc", "explanation"]);

    questions.push({
      type: "mcq",
      question: questionText,
      description: description || "",
      options: options.slice(0, 6),
      correctAnswers,
      isMultiple: correctAnswers.length > 1,
      _uploadWarning:
        correctAnswers.length === 0
          ? "No matching correct answer — please set manually"
          : "",
    });
  });

  return { questions, errors };
}

function downloadDayMcqSampleCsv() {
  const sample = [
    {
      question: "What is the capital of France?",
      description: "Geography",
      option1: "Paris",
      option2: "London",
      option3: "Berlin",
      option4: "Madrid",
      answer: "Paris",
    },
    {
      question: "Which are programming languages?",
      description: "Multiple answers",
      option1: "Python",
      option2: "HTML",
      option3: "JavaScript",
      option4: "CSS",
      answer: "Python,JavaScript",
    },
    {
      question: "What is 2 + 2?",
      description: "",
      option1: "3",
      option2: "4",
      option3: "5",
      option4: "6",
      answer: "B",
    },
  ];
  const csv = Papa.unparse(sample);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "day-mcq-sample.csv";
  a.click();
  URL.revokeObjectURL(url);
}

function CourseSubjectTypeBadge({ isNonTechnical, className = "" }) {
  if (isNonTechnical === true) {
    return (
      <span
        className={`inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800 ${className}`}
      >
        Non-technicalm
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center rounded-full bg-[#00448a]/10 px-2 py-0.5 text-[10px] font-medium text-[#00448a] ${className}`}
    >
      Technical subjects
    </span>
  );
}

export default function ManageCRTCourses() {
  const router = useRouter();
  const params = useParams();
  const search = useSearchParams();
  const crtId = params?.crtId;
  const initialCourseId = search?.get("course") || "";
  const initialBatchId = search?.get("batch") || "";

  const { user, loading, hasCrtManagerAccess: isAdmin, collegeSubdomain } = useAdminAccess();

  const [crtCourses, setCrtCourses] = useState([]);
  const [crtTests, setCrtTests] = useState([]);
  const [activeCourseId, setActiveCourseId] = useState(initialCourseId);
  const [activeTestId, setActiveTestId] = useState("");
  const [activeItemType, setActiveItemType] = useState("course"); // "course" | "test"

  const [course, setCourse] = useState(null);
  const [savingCourse, setSavingCourse] = useState(false);

  const [chapters, setChapters] = useState([]);
  const [chapterSavingId, setChapterSavingId] = useState("");
  const [newChapter, setNewChapter] = useState({
    title: "",
    topics: "",
    video: "",
    pptUrl: "",
    pdfDocument: "",
    liveClassLink: "",
    recordedClassLink: "",
    classDocs: "",
    order: 1,
  });
  const [progressTests, setProgressTests] = useState([]);
  const [loadingProgressTests, setLoadingProgressTests] = useState(false);
  const [editingTestId, setEditingTestId] = useState(null);
  const [editingTest, setEditingTest] = useState(null);
  const [questionEditTestId, setQuestionEditTestId] = useState(null);
  const [questionDrafts, setQuestionDrafts] = useState([]);
  const [mcqUploading, setMcqUploading] = useState(false);
  const [mcqUploadInfo, setMcqUploadInfo] = useState("");
  const [mcqUploadPreview, setMcqUploadPreview] = useState(null); // { questions, errors, mode }
  const mcqFileInputRef = useRef(null);
  const [removingCourseId, setRemovingCourseId] = useState("");
  const [expandedChapterId, setExpandedChapterId] = useState(null);
  const [showAddChapterForm, setShowAddChapterForm] = useState(false);
  const [showCreateCrtTestModal, setShowCreateCrtTestModal] = useState(false);
  const [newCrtTest, setNewCrtTest] = useState({
    name: "",
    durationMinutes: "",
  });
  const [creatingCrtTest, setCreatingCrtTest] = useState(false);
  const [crtTestSections, setCrtTestSections] = useState([]);
  const [savingCrtTestQuestions, setSavingCrtTestQuestions] = useState(false);
  const [activeSectionIndex, setActiveSectionIndex] = useState(0);
  const [editingCrtTestId, setEditingCrtTestId] = useState("");
  const [crtName, setCrtName] = useState("");
  const [crtBatches, setCrtBatches] = useState([]);
  const [forkBatchId, setForkBatchId] = useState("");
  const [forkBusy, setForkBusy] = useState(false);

  const sortedChapters = useMemo(
    () =>
      sortChaptersByOrder(chapters).map((ch, index) => ({
        ...ch,
        order: index + 1,
      })),
    [chapters]
  );

  function chapterDocRef(courseId, chapterId) {
    return firestoreHelpers.doc(
      db,
      "crt",
      crtId,
      "courses",
      courseId,
      "chapters",
      chapterId
    );
  }

  const loadAndNormalizeChapters = useCallback(
    async (courseId, courseIdForTests) => {
      const snap = await firestoreHelpers.getDocs(
        firestoreHelpers.collection(
          db,
          "crt",
          crtId,
          "courses",
          courseId,
          "chapters"
        )
      );
      let list = snap.docs.map((d) => {
        const data = d.data() || {};
        return { id: d.id, ...data, liveClassLink: normalizeLiveClassLink(data) };
      });
      if (!chaptersNeedRenumbering(list)) {
        return sortChaptersByOrder(list);
      }
      const orderRemap = buildChapterOrderRemap(list);
      list = await renumberChaptersSequential(list, (chapterId, newOrder) =>
        firestoreHelpers.updateDoc(
          firestoreHelpers.doc(
            db,
            "crt",
            crtId,
            "courses",
            courseId,
            "chapters",
            chapterId
          ),
          { order: newOrder }
        )
      );
      if (orderRemap.size > 0 && courseIdForTests) {
        const testSnap = await mcqGetDocs(
          mcqCollection(mcqDb, "copiedcourses", courseIdForTests, "assignments")
        );
        const tests = testSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
        await remapProgressTestsByOrderMap(tests, orderRemap, {
          updateTestDay: (testId, day, title) =>
            mcqUpdateDoc(
              mcqDoc(
                mcqDb,
                "copiedcourses",
                courseIdForTests,
                "assignments",
                testId
              ),
              title ? { day, title } : { day }
            ),
        });
      }
      return list;
    },
    [crtId]
  );

  const fetchCrtProgram = useCallback(async () => {
    if (!crtId) return;
    try {
      const snap = await firestoreHelpers.getDoc(
        firestoreHelpers.doc(db, "crt", crtId)
      );
      if (snap.exists()) {
        const data = snap.data() || {};
        setCrtName(data.name || data.title || crtId);
      } else {
        setCrtName(crtId);
      }
    } catch (err) {
      console.error("Failed to load CRT program", err);
      setCrtName(crtId);
    }
  }, [crtId]);

  const fetchCrtCourses = useCallback(async function fetchCrtCourses() {
    if (!crtId) return;
    const snap = await firestoreHelpers.getDocs(
      firestoreHelpers.collection(db, "crt", crtId, "courses")
    );
    const list = await enrichCrtCoursesWithSubjectType(
      db,
      firestoreHelpers,
      snap.docs.map((d) => ({ id: d.id, ...d.data() })),
      collegeSubdomain
    );
    setCrtCourses(list);
    if (!activeCourseId && list.length > 0) {
      const fromUrl = initialCourseId && list.find((c) => c.id === initialCourseId);
      if (fromUrl) {
        setActiveCourseId(fromUrl.id);
      } else {
        setActiveCourseId(list[0].id);
      }
    }
  }, [crtId, activeCourseId, initialCourseId, collegeSubdomain]);

  useEffect(() => {
    if (!crtId) return;
    let cancelled = false;
    firestoreHelpers
      .getDocs(firestoreHelpers.collection(db, "crt", crtId, "batches"))
      .then((snap) => {
        if (cancelled) return;
        setCrtBatches(
          snap.docs
            .map((d) => ({ id: d.id, name: d.data()?.name || d.id }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        );
        if (initialBatchId && snap.docs.some((d) => d.id === initialBatchId)) {
          setForkBatchId(initialBatchId);
        }
      })
      .catch(() => !cancelled && setCrtBatches([]));
    return () => {
      cancelled = true;
    };
  }, [crtId, initialBatchId]);

  const batchNameById = useMemo(
    () => Object.fromEntries(crtBatches.map((b) => [b.id, b.name])),
    [crtBatches]
  );
  const activeCourseMeta = crtCourses.find((c) => c.id === activeCourseId) || null;

  async function handleCreateBatchCopy() {
    if (!activeCourseMeta || !forkBatchId) return;
    const batchName = batchNameById[forkBatchId] || forkBatchId;
    if (
      !confirm(
        `Create a separate copy of "${activeCourseMeta.title || "this course"}" for ${batchName}?\n\n` +
          `${batchName} will use the copy (days, tests, unlocks and attendance move to it). ` +
          "Changes to the copy will not affect other batches, and changes to the shared course will no longer reach this batch."
      )
    ) {
      return;
    }
    try {
      setForkBusy(true);
      const newId = await forkCourseForBatch(db, {
        crtId,
        courseId: activeCourseMeta.id,
        batchId: forkBatchId,
        batchName,
        userId: user?.uid,
      });
      setForkBatchId("");
      await fetchCrtCourses();
      setActiveCourseId(newId);
      router.push(`/Admin/crt/${crtId}/manage?course=${newId}`);
    } catch (e) {
      console.error(e);
      alert(e?.message || "Failed to create the batch copy.");
    } finally {
      setForkBusy(false);
    }
  }

  async function handleRemoveBatchCopy() {
    if (!activeCourseMeta?.forkedFromCourseId) return;
    const batchName = activeCourseMeta.forkedForBatchName || "this batch";
    if (
      !confirm(
        `Delete ${batchName}'s copy and move it back to the shared course?\n\n` +
          "Days, tests, day unlocks and attendance recorded on this copy will be removed."
      )
    ) {
      return;
    }
    try {
      setForkBusy(true);
      const originalId = activeCourseMeta.forkedFromCourseId;
      await removeBatchCopy(db, { crtId, copyCourseId: activeCourseMeta.id });
      await fetchCrtCourses();
      setActiveCourseId(originalId);
      router.push(`/Admin/crt/${crtId}/manage?course=${originalId}`);
    } catch (e) {
      console.error(e);
      alert(e?.message || "Failed to remove the batch copy.");
    } finally {
      setForkBusy(false);
    }
  }

  const fetchCrtTests = useCallback(async function fetchCrtTests() {
    if (!crtId) return;
    const snap = await firestoreHelpers.getDocs(
      firestoreHelpers.collection(db, "crt", crtId, "tests")
    );
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    setCrtTests(list);
    // If currently viewing a test that no longer exists, clear it
    if (activeItemType === "test" && activeTestId) {
      const stillExists = list.some((t) => t.id === activeTestId);
      if (!stillExists) {
        setActiveTestId("");
        setActiveItemType("course");
        setCrtTestSections([]);
        setQuestionDrafts([]);
      }
    }
  }, [crtId, activeItemType, activeTestId]);

  const fetchCourseAndChapters = useCallback(
    async function fetchCourseAndChapters(courseId) {
      if (!crtId || !courseId) return;
      const [courseSnap, chapterSnap] = await Promise.all([
        firestoreHelpers.getDoc(
          firestoreHelpers.doc(db, "crt", crtId, "courses", courseId)
        ),
        firestoreHelpers.getDocs(
          firestoreHelpers.collection(
            db,
            "crt",
            crtId,
            "courses",
            courseId,
            "chapters"
          )
        ),
      ]);

      if (courseSnap.exists()) {
        const data = courseSnap.data();
        const isNonTechnical = await resolveCourseIsNonTechnical(
          db,
          firestoreHelpers,
          data,
          collegeSubdomain
        );
        setCourse({
          id: courseSnap.id,
          title: data.title || "",
          description: data.description || "",
          courseCode: data.courseCode || "",
          syllabus: Array.isArray(data.syllabus) ? data.syllabus : [],
          sourceCourseId: data.sourceCourseId || "",
          isNonTechnical,
        });
      }

      const list = await loadAndNormalizeChapters(
        courseId,
        courseSnap.exists() ? courseSnap.id : courseId
      );
      setChapters(list);
    },
    [crtId, collegeSubdomain, loadAndNormalizeChapters]
  );

  useEffect(() => {
    if (!crtId || !user) return;
    fetchCrtProgram();
    fetchCrtCourses();
    fetchCrtTests();
  }, [crtId, user, fetchCrtProgram, fetchCrtCourses, fetchCrtTests]);

  useEffect(() => {
    if (activeItemType !== "course" || !activeCourseId) {
      return;
    }
    fetchCourseAndChapters(activeCourseId);
  }, [activeItemType, activeCourseId, fetchCourseAndChapters]);

  useEffect(() => {
    setShowAddChapterForm(false);
  }, [activeCourseId]);

  async function fetchChapters(courseId) {
    if (!crtId || !courseId) return;
    const list = await loadAndNormalizeChapters(
      courseId,
      course?.id || courseId
    );
    setChapters(list);
  }

  useEffect(() => {
    if (activeItemType !== "test" || !activeTestId) {
      setCrtTestSections([]);
      setActiveSectionIndex(0);
      return;
    }
    const test = crtTests.find((t) => t.id === activeTestId);
    if (!test) {
      setCrtTestSections([]);
      setActiveSectionIndex(0);
      return;
    }

    // Prefer structured sections if present; otherwise wrap flat questions in a single section
    if (Array.isArray(test.sections) && test.sections.length > 0) {
      setCrtTestSections(test.sections);
      setActiveSectionIndex(0);
    } else if (Array.isArray(test.questions) && test.questions.length > 0) {
      setCrtTestSections([
        {
          title: "Section 1",
          questions: test.questions.map((q) => ({
            text: q.text || q.question || "",
            options: Array.isArray(q.options) ? q.options : ["", "", "", ""],
            correctAnswers: Array.isArray(q.correctAnswers)
              ? q.correctAnswers
              : [],
            isMultiple:
              typeof q.isMultiple === "boolean"
                ? q.isMultiple
                : Array.isArray(q.correctAnswers) && q.correctAnswers.length > 1,
          })),
        },
      ]);
      setActiveSectionIndex(0);
    } else {
      setCrtTestSections([]);
      setActiveSectionIndex(0);
    }
  }, [activeItemType, activeTestId, crtTests]);

  useEffect(() => {
    async function fetchProgressTests() {
      try {
        if (!course || !course.id) {
          setProgressTests([]);
          return;
        }
        const courseIdToUse = course.id;
        setLoadingProgressTests(true);
        const snap = await mcqGetDocs(
          mcqCollection(mcqDb, "copiedcourses", courseIdToUse, "assignments")
        );
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        list.sort((a, b) => (a.day || 0) - (b.day || 0));
        const healed = await healProgressTestTitles(list, {
          updateTest: (testId, patch) =>
            mcqUpdateDoc(
              mcqDoc(
                mcqDb,
                "copiedcourses",
                courseIdToUse,
                "assignments",
                testId
              ),
              patch
            ),
        });
        healed.sort((a, b) => (a.day || 0) - (b.day || 0));
        setProgressTests(healed);
      } catch (e) {
        console.error("Failed to load progress tests:", e);
        setProgressTests([]);
      } finally {
        setLoadingProgressTests(false);
      }
    }
    fetchProgressTests();
  }, [course]);

  async function saveCourse(e) {
    e.preventDefault();
    if (!course || !crtId) return;
    try {
      setSavingCourse(true);
      await firestoreHelpers.updateDoc(
        firestoreHelpers.doc(db, "crt", crtId, "courses", course.id),
        {
          title: course.title,
          description: course.description,
          courseCode: course.courseCode,
          syllabus:
            typeof course.syllabus === "string"
              ? course.syllabus.split(",").map((s) => s.trim()).filter(Boolean)
              : course.syllabus || [],
          updatedAt: new Date().toISOString(),
          updatedBy: user?.uid || null,
        }
      );
      await fetchCrtCourses();
      alert("Course saved.");
    } finally {
      setSavingCourse(false);
    }
  }

  async function addChapter(e) {
    e.preventDefault();
    if (!crtId || !activeCourseId) return;
    const nextDay = sortChaptersByOrder(chapters).length + 1;
    try {
      setChapterSavingId("new");
      await firestoreHelpers.addDoc(
        firestoreHelpers.collection(
          db,
          "crt",
          crtId,
          "courses",
          activeCourseId,
          "chapters"
        ),
        {
          title: newChapter.title || "",
          topics: newChapter.topics || "",
          video: newChapter.video || "",
          pptUrl: newChapter.pptUrl || "",
          pdfDocument: newChapter.pdfDocument || "",
          liveClassLink: newChapter.liveClassLink || "",
          recordedClassLink: newChapter.recordedClassLink || "",
          classDocs: newChapter.classDocs || "",
          order: nextDay,
          createdAt: new Date().toISOString(),
        }
      );
      setNewChapter({
        title: "",
        topics: "",
        video: "",
        pptUrl: "",
        pdfDocument: "",
        liveClassLink: "",
        recordedClassLink: "",
        classDocs: "",
        order: 1,
      });
      await fetchChapters(activeCourseId);
      setShowAddChapterForm(false);
    } finally {
      setChapterSavingId("");
    }
  }

  async function updateChapter(ch) {
    if (!crtId || !activeCourseId) return;
    try {
      setChapterSavingId(ch.id);
      await firestoreHelpers.updateDoc(
        firestoreHelpers.doc(
          db,
          "crt",
          crtId,
          "courses",
          activeCourseId,
          "chapters",
          ch.id
        ),
        {
          title: ch.title || "",
          topics: ch.topics || "",
          video: ch.video || "",
          pptUrl: ch.pptUrl || "",
          pdfDocument: ch.pdfDocument || "",
          liveClassLink: ch.liveClassLink || "",
          recordedClassLink: ch.recordedClassLink || "",
          classDocs: ch.classDocs || "",
          order: Number(ch.order) || 1,
          updatedAt: new Date().toISOString(),
        }
      );
      await fetchChapters(activeCourseId);
    } finally {
      setChapterSavingId("");
    }
  }

  async function deleteChapter(id) {
    if (!crtId || !activeCourseId) return;
    if (!confirm("Delete this chapter?")) return;

    const deleted = chapters.find((c) => c.id === id);
    const deletedOrder = Number(deleted?.order) || 0;
    const courseIdForTests = course?.id || activeCourseId;

    await firestoreHelpers.deleteDoc(chapterDocRef(activeCourseId, id));

    const snap = await firestoreHelpers.getDocs(
      firestoreHelpers.collection(
        db,
        "crt",
        crtId,
        "courses",
        activeCourseId,
        "chapters"
      )
    );
    let list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    list = await renumberChaptersSequential(list, (chapterId, newOrder) =>
      firestoreHelpers.updateDoc(chapterDocRef(activeCourseId, chapterId), {
        order: newOrder,
      })
    );
    setChapters(list);

    if (deletedOrder > 0 && courseIdForTests) {
      const testSnap = await mcqGetDocs(
        mcqCollection(mcqDb, "copiedcourses", courseIdForTests, "assignments")
      );
      const tests = testSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      await remapProgressTestsAfterDayDelete(tests, deletedOrder, {
        deleteTest: (testId) =>
          mcqDeleteDoc(
            mcqDoc(
              mcqDb,
              "copiedcourses",
              courseIdForTests,
              "assignments",
              testId
            )
          ),
        updateTestDay: (testId, day, title) =>
          mcqUpdateDoc(
            mcqDoc(
              mcqDb,
              "copiedcourses",
              courseIdForTests,
              "assignments",
              testId
            ),
            title ? { day, title } : { day }
          ),
      });
      const reloadSnap = await mcqGetDocs(
        mcqCollection(mcqDb, "copiedcourses", courseIdForTests, "assignments")
      );
      const reloaded = reloadSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      reloaded.sort((a, b) => (a.day || 0) - (b.day || 0));
      const healed = await healProgressTestTitles(reloaded, {
        updateTest: (testId, patch) =>
          mcqUpdateDoc(
            mcqDoc(
              mcqDb,
              "copiedcourses",
              courseIdForTests,
              "assignments",
              testId
            ),
            patch
          ),
      });
      healed.sort((a, b) => (a.day || 0) - (b.day || 0));
      setProgressTests(healed);
    }
  }

  async function removeCourseFromCrt(courseId) {
    if (!crtId || !courseId) return;
    if (!confirm("Remove this course from CRT? This will delete the course copy and all its chapters.")) return;
    try {
      setRemovingCourseId(courseId);
      
      // Delete chapters
      const chaptersSnap = await firestoreHelpers.getDocs(
        firestoreHelpers.collection(
          db,
          "crt",
          crtId,
          "courses",
          courseId,
          "chapters"
        )
      );
      for (const ch of chaptersSnap.docs) {
        await firestoreHelpers.deleteDoc(ch.ref);
      }
      
      // Delete assignments/progress tests
      try {
        const assignmentsSnap = await mcqGetDocs(
          mcqCollection(mcqDb, "copiedcourses", courseId, "assignments")
        );
        for (const assignmentDoc of assignmentsSnap.docs) {
          await mcqDeleteDoc(
            mcqDoc(mcqDb, "copiedcourses", courseId, "assignments", assignmentDoc.id)
          );
        }
      } catch (assignError) {
        console.error("Error deleting assignments:", assignError);
      }
      
      // Delete the course copy
      await firestoreHelpers.deleteDoc(
        firestoreHelpers.doc(db, "crt", crtId, "courses", courseId)
      );
      
      await fetchCrtCourses();
      if (activeCourseId === courseId && crtCourses.length > 1) {
        const remaining = crtCourses.filter((c) => c.id !== courseId);
        if (remaining.length > 0) {
          setActiveCourseId(remaining[0].id);
        } else {
          setActiveCourseId("");
          setCourse(null);
          setChapters([]);
        }
      }
      alert("Course removed from CRT.");
    } catch (e) {
      console.error(e);
      alert("Failed to remove course from CRT.");
    } finally {
      setRemovingCourseId("");
    }
  }

  async function createOrUpdateCrtTest(e) {
    e.preventDefault();
    if (!crtId || !newCrtTest.name.trim()) {
      alert("Please enter a test name.");
      return;
    }
    try {
      setCreatingCrtTest(true);
      const duration = Number(newCrtTest.durationMinutes) || 0;
      if (editingCrtTestId) {
        // Update existing test meta only
        await firestoreHelpers.updateDoc(
          firestoreHelpers.doc(db, "crt", crtId, "tests", editingCrtTestId),
          {
            name: newCrtTest.name.trim(),
            durationMinutes: duration,
            updatedAt: new Date().toISOString(),
          }
        );
        setActiveItemType("test");
        setActiveTestId(editingCrtTestId);
      } else {
        // Create new test
        const ref = await firestoreHelpers.addDoc(
          firestoreHelpers.collection(db, "crt", crtId, "tests"),
          {
            name: newCrtTest.name.trim(),
            durationMinutes: duration,
            createdAt: new Date().toISOString(),
            createdBy: user?.uid || null,
            sections: [],
          }
        );
        setActiveItemType("test");
        setActiveTestId(ref.id);
      }
      setNewCrtTest({ name: "", durationMinutes: "" });
      setEditingCrtTestId("");
      setShowCreateCrtTestModal(false);
      await fetchCrtTests();
    } catch (e) {
      console.error(e);
      alert(editingCrtTestId ? "Failed to update CRT test." : "Failed to create CRT test.");
    } finally {
      setCreatingCrtTest(false);
    }
  }

  async function saveCrtTestQuestions() {
    if (!crtId || !activeTestId) return;
    try {
      setSavingCrtTestQuestions(true);
      await firestoreHelpers.updateDoc(
        firestoreHelpers.doc(db, "crt", crtId, "tests", activeTestId),
        {
          sections: crtTestSections,
          updatedAt: new Date().toISOString(),
        }
      );
      await fetchCrtTests();
      alert("Questions saved for this CRT test.");
    } catch (e) {
      console.error(e);
      alert("Failed to save CRT test questions.");
    } finally {
      setSavingCrtTestQuestions(false);
    }
  }

  async function deleteCrtTest(testId) {
    if (!crtId || !testId) return;
    const confirmed = confirm(
      "Are you sure you want to delete this CRT test? This will remove all its sections and questions."
    );
    if (!confirmed) return;
    try {
      await firestoreHelpers.deleteDoc(
        firestoreHelpers.doc(db, "crt", crtId, "tests", testId)
      );
      if (activeItemType === "test" && activeTestId === testId) {
        setActiveTestId("");
        setCrtTestSections([]);
        setActiveSectionIndex(0);
      }
      await fetchCrtTests();
    } catch (e) {
      console.error(e);
      alert("Failed to delete CRT test.");
    }
  }

  async function saveProgressTestMeta() {
    if (!course || !course.id || !editingTestId || !editingTest) return;
    const courseIdToUse = course.id;
    try {
      const ref = mcqDoc(
        mcqDb,
        "copiedcourses",
        courseIdToUse,
        "assignments",
        editingTestId
      );
      await mcqUpdateDoc(ref, {
        title: editingTest.title || "",
        dueDate: editingTest.dueDate || "",
        day: Number(editingTest.day) || 1,
        type: editingTest.type || "mcq",
      });
      alert("Progress test updated.");
      setEditingTestId(null);
      setEditingTest(null);
      const snap = await mcqGetDocs(
        mcqCollection(mcqDb, "copiedcourses", courseIdToUse, "assignments")
      );
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      list.sort((a, b) => (a.day || 0) - (b.day || 0));
      setProgressTests(list);
    } catch (e) {
      console.error("Failed to update progress test:", e);
      alert("Failed to update progress test.");
    }
  }

  async function deleteProgressTest(id) {
    if (!course || !course.id || !id) return;
    const courseIdToUse = course.id;
    if (!confirm("Delete this progress test?")) return;
    try {
      const ref = mcqDoc(mcqDb, "copiedcourses", courseIdToUse, "assignments", id);
      await mcqDeleteDoc(ref);
      setProgressTests((prev) => prev.filter((t) => t.id !== id));
      if (editingTestId === id) {
        setEditingTestId(null);
        setEditingTest(null);
      }
      alert("Progress test deleted.");
    } catch (e) {
      console.error("Failed to delete progress test:", e);
      alert("Failed to delete progress test.");
    }
  }

  async function addProgressTestForDay(dayNumber, type) {
    if (!course || !course.id) return;
    const courseIdToUse = course.id;
    try {
      const ref = mcqCollection(mcqDb, "copiedcourses", courseIdToUse, "assignments");
      await mcqAddDoc(ref, {
        title:
          type === "coding"
            ? `Day ${dayNumber} Coding Test`
            : `Day ${dayNumber} MCQ Test`,
        dueDate: "",
        day: Number(dayNumber) || 1,
        type,
        questions: [],
      });
      const snap = await mcqGetDocs(
        mcqCollection(mcqDb, "copiedcourses", courseIdToUse, "assignments")
      );
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      list.sort((a, b) => (a.day || 0) - (b.day || 0));
      setProgressTests(list);
      alert(
        type === "coding"
          ? `Coding progress test created for Day ${dayNumber}.`
          : `MCQ progress test created for Day ${dayNumber}.`
      );
    } catch (e) {
      console.error("Failed to add progress test:", e);
      alert("Failed to add progress test.");
    }
  }

  async function saveTestQuestions() {
    if (!course || !course.id || !questionEditTestId) return;
    const courseIdToUse = course.id;
    try {
      const cleaned = (Array.isArray(questionDrafts) ? questionDrafts : []).map(
        (q) => {
          const { _uploadWarning, ...rest } = q || {};
          return rest;
        }
      );
      const ref = mcqDoc(
        mcqDb,
        "copiedcourses",
        courseIdToUse,
        "assignments",
        questionEditTestId
      );
      await mcqUpdateDoc(ref, {
        questions: cleaned,
      });
      alert("Questions updated.");
      setQuestionEditTestId(null);
      setQuestionDrafts([]);
      setMcqUploadPreview(null);
      setMcqUploadInfo("");
      const snap = await mcqGetDocs(
        mcqCollection(mcqDb, "copiedcourses", courseIdToUse, "assignments")
      );
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      list.sort((a, b) => (a.day || 0) - (b.day || 0));
      setProgressTests(list);
    } catch (e) {
      console.error("Failed to update questions:", e);
      alert("Failed to update questions.");
    }
  }

  function processDayMcqUploadRows(rows) {
    const { questions, errors } = parseDayMcqRows(rows);
    if (questions.length === 0) {
      setMcqUploadInfo(
        "No valid questions found. Use columns: question, option1–option4, answer (A–D, 1–4, or option text)."
      );
      setMcqUploadPreview(null);
      return;
    }
    setMcqUploadPreview({ questions, errors });
    setMcqUploadInfo(
      `Parsed ${questions.length} question(s)${
        errors.length ? ` · ${errors.length} warning(s)` : ""
      }. Review below, then Apply.`
    );
  }

  function handleDayMcqFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const ext = file.name.split(".").pop()?.toLowerCase();
    setMcqUploading(true);
    setMcqUploadInfo("");
    setMcqUploadPreview(null);

    const finish = () => {
      setMcqUploading(false);
      if (e.target) e.target.value = "";
    };

    if (ext === "csv") {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        complete: (results) => {
          try {
            processDayMcqUploadRows(results.data || []);
          } catch (err) {
            console.error(err);
            setMcqUploadInfo("Failed to process CSV.");
          } finally {
            finish();
          }
        },
        error: () => {
          setMcqUploadInfo("Failed to read CSV file.");
          finish();
        },
      });
      return;
    }

    if (ext === "xlsx" || ext === "xls") {
      (async () => {
        try {
          const rows = await readXlsxFile(file);
          if (!rows || rows.length === 0) {
            setMcqUploadInfo("Empty Excel file.");
            return;
          }
          const [header, ...dataRows] = rows;
          const keys = header.map((h) => String(h || "").trim());
          const jsonData = dataRows.map((row) => {
            const obj = {};
            for (let i = 0; i < keys.length; i++) {
              obj[keys[i]] = row[i] != null ? String(row[i]) : "";
            }
            return obj;
          });
          processDayMcqUploadRows(jsonData);
        } catch (err) {
          console.error(err);
          setMcqUploadInfo("Failed to read Excel file.");
        } finally {
          finish();
        }
      })();
      return;
    }

    setMcqUploadInfo("Please upload a .csv, .xlsx, or .xls file.");
    finish();
  }

  function applyDayMcqUpload(mode) {
    if (!mcqUploadPreview?.questions?.length) return;
    const incoming = mcqUploadPreview.questions.map((q) => ({ ...q }));
    if (mode === "replace") {
      setQuestionDrafts(incoming);
    } else {
      setQuestionDrafts((prev) => [...(prev || []), ...incoming]);
    }
    setMcqUploadInfo(
      mode === "replace"
        ? `Replaced questions with ${incoming.length} uploaded MCQ(s). Edit if needed, then Save All.`
        : `Attached ${incoming.length} MCQ(s). Edit if needed, then Save All.`
    );
    setMcqUploadPreview(null);
  }

  function logout() {
    signOut(auth);
  }

  if (loading) return <div>Loading...</div>;
  if (!user || !isAdmin) return <div>Access Denied</div>;

  const syllabusText = Array.isArray(course?.syllabus)
    ? course.syllabus.join(", ")
    : course?.syllabus || "";

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
            CRT Program
          </p>
          <h1 className="text-2xl font-bold text-slate-900">
            {crtName || "Loading…"}
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Manage CRT courses and tests. Select a course on the left to edit it.
          </p>
        </div>
        <div className="flex gap-3">
          <Link
            href={`/Admin/crt/crt`}
            className="px-3 py-2 rounded-md bg-slate-100 hover:bg-slate-200"
          >
            Back
          </Link>
          <button
            onClick={logout}
            className="px-3 py-2 rounded-md bg-red-600 text-white hover:bg-red-700"
          >
            Logout
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <aside className="lg:col-span-1 rounded-xl border bg-white p-4 space-y-4">
          <div className="flex items-center justify-between mb-1">
            <h2 className="font-semibold">Courses in CRT</h2>
            <button
              type="button"
              onClick={() => setShowCreateCrtTestModal(true)}
              className="px-2 py-1 rounded-md bg-emerald-600 text-white text-xs hover:bg-emerald-700"
            >
              + Create CRT Test
            </button>
          </div>
          <div className="space-y-2">
            {crtCourses.length === 0 && (
              <div className="text-sm text-slate-500">No courses assigned.</div>
            )}
            {crtCourses.map((c) => (
              <div
                key={c.id}
                className={`border rounded-md px-3 py-2 flex items-center justify-between ${
                  activeItemType === "course" && activeCourseId === c.id
                    ? "bg-blue-50 border-blue-200"
                    : ""
                }`}
              >
                <button
                  onClick={() => {
                    setActiveItemType("course");
                    setActiveCourseId(c.id);
                    setActiveTestId("");
                    router.push(`/Admin/crt/${crtId}/manage?course=${c.id}`);
                  }}
                  className="text-left flex-1"
                >
                  <div className="font-medium">{c.title || "Untitled"}</div>
                  <div className="text-xs text-slate-500">
                    {c.courseCode || "No code"}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    <CourseSubjectTypeBadge isNonTechnical={c.isNonTechnical === true} />
                    {c.forkedFromCourseId ? (
                      <span className="inline-flex rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-semibold text-violet-800">
                        Only {c.forkedForBatchName || "one batch"}
                      </span>
                    ) : Array.isArray(c.hiddenForBatchIds) && c.hiddenForBatchIds.length > 0 ? (
                      <span className="inline-flex rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                        Not for: {c.hiddenForBatchIds.map((b) => batchNameById[b] || b).join(", ")}
                      </span>
                    ) : null}
                  </div>
                </button>
                <button
                  onClick={() => removeCourseFromCrt(c.id)}
                  disabled={removingCourseId === c.id}
                  className="px-2 py-1 rounded-md bg-red-600 text-white text-xs disabled:opacity-50 ml-2"
                >
                  {removingCourseId === c.id ? "Removing..." : "Remove"}
                </button>
              </div>
            ))}
          </div>

          <div className="border-t pt-3 mt-4">
            <h3 className="font-semibold text-sm mb-2">CRT Tests</h3>
            <div className="space-y-2">
              {crtTests.length === 0 && (
                <div className="text-xs text-slate-500">
                  No CRT tests yet. Use &quot;Create CRT Test&quot; above.
                </div>
              )}
              {crtTests.map((t) => (
                <div
                  key={t.id}
                  className={`border rounded-md px-3 py-2 flex items-center justify-between text-xs ${
                    activeItemType === "test" && activeTestId === t.id
                      ? "bg-purple-50 border-purple-300"
                      : "bg-white"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setActiveItemType("test");
                      setActiveTestId(t.id);
                    }}
                    className="text-left flex-1"
                  >
                    <div className="font-medium text-slate-800">
                      {t.name || "Unnamed CRT Test"}
                    </div>
                    <div className="text-[11px] text-slate-500 flex gap-2 flex-wrap">
                      {t.durationMinutes
                        ? `Duration: ${t.durationMinutes} min`
                        : "No duration set"}
                      {Array.isArray(t.sections) && t.sections.length > 0 && (
                        <span>
                          • Questions:{" "}
                          {t.sections.reduce(
                            (sum, sec) =>
                              sum +
                              (Array.isArray(sec.questions)
                                ? sec.questions.length
                                : 0),
                            0
                          )}
                        </span>
                      )}
                    </div>
                  </button>
                  <div className="flex items-center gap-1 ml-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingCrtTestId(t.id);
                        setNewCrtTest({
                          name: t.name || "",
                          durationMinutes: t.durationMinutes
                            ? String(t.durationMinutes)
                            : "",
                        });
                        setShowCreateCrtTestModal(true);
                      }}
                      className="px-2 py-1 rounded-md bg-slate-100 text-[11px] hover:bg-slate-200"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteCrtTest(t.id)}
                      className="px-2 py-1 rounded-md bg-red-600 text-white text-[11px]"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </aside>

        <section className="lg:col-span-2 rounded-xl border bg-white p-4">
          {activeItemType === "test" ? (
            !activeTestId ? (
              <div className="text-sm text-slate-500">
                Select a CRT test from the left to manage its questions.
              </div>
            ) : (
              <div className="space-y-4">
                {(() => {
                  const test = crtTests.find((t) => t.id === activeTestId);
                  if (!test) {
                    return (
                      <p className="text-sm text-slate-500">
                        CRT test not found. Please select another test.
                      </p>
                    );
                  }
                  return (
                    <>
                      <div className="space-y-1">
                        <h2 className="text-lg font-semibold text-slate-800">
                          {test.name || "Unnamed CRT Test"}
                        </h2>
                        <p className="text-xs text-slate-500">
                          Duration:{" "}
                          {test.durationMinutes
                            ? `${test.durationMinutes} minutes`
                            : "Not set"}
                        </p>
                      </div>

                      <div className="flex items-center justify-between mt-4">
                        <h3 className="font-semibold text-sm">
                          Sections & Questions
                        </h3>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setCrtTestSections((prev) => {
                                const next = [
                                  ...prev,
                                  {
                                    title: `Section ${prev.length + 1}`,
                                    questions: [],
                                  },
                                ];
                                setActiveSectionIndex(next.length - 1);
                                return next;
                              })
                            }
                            className="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs"
                          >
                            + Add Section
                          </button>
                          <button
                            type="button"
                            onClick={saveCrtTestQuestions}
                            disabled={savingCrtTestQuestions}
                            className="px-3 py-1.5 rounded-md bg-blue-600 text-white text-xs disabled:opacity-50"
                          >
                            {savingCrtTestQuestions
                              ? "Saving..."
                              : "Save All"}
                          </button>
                        </div>
                      </div>

                      <div className="space-y-3 max-h-[520px] overflow-y-auto pr-1 mt-2">
                        {crtTestSections.length === 0 && (
                          <p className="text-xs text-slate-500">
                            No sections yet. Click &quot;Add Section&quot; to
                            start.
                          </p>
                        )}
                        {crtTestSections.length > 0 && (
                          <div className="flex items-center gap-2 mb-1">
                            <label className="text-[11px] text-slate-600">
                              Active section:
                            </label>
                            <select
                              className="border rounded-md px-2 py-1 text-[11px]"
                              value={String(activeSectionIndex)}
                              onChange={(e) => {
                                const idx = Number(e.target.value);
                                setActiveSectionIndex(
                                  Number.isNaN(idx) ? 0 : idx
                                );
                              }}
                            >
                              <option value="-1">Hide all sections</option>
                              {crtTestSections.map((section, idx) => (
                                <option key={idx} value={idx}>
                                  {`Section ${idx + 1}${
                                    section.title ? ` - ${section.title}` : ""
                                  }`}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                        {crtTestSections.map((section, sIdx) => {
                          if (activeSectionIndex === -1 || sIdx !== activeSectionIndex)
                            return null;
                          const sectionQuestions =
                            Array.isArray(section.questions) && section.questions.length
                              ? section.questions
                              : [];
                          return (
                            <div
                              key={sIdx}
                              className="border rounded-md p-3 bg-slate-50 space-y-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                                    Section {sIdx + 1}
                                  </span>
                                  <input
                                    className="border rounded-md px-2 py-1 text-xs"
                                    value={section.title || ""}
                                    onChange={(e) => {
                                      const next = [...crtTestSections];
                                      next[sIdx] = {
                                        ...next[sIdx],
                                        title: e.target.value,
                                      };
                                      setCrtTestSections(next);
                                    }}
                                    placeholder="Section title (optional)"
                                  />
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCrtTestSections((prev) => {
                                      const next = prev.filter((_, i) => i !== sIdx);
                                      const newIndex =
                                        next.length === 0
                                          ? 0
                                          : Math.min(
                                              activeSectionIndex >= sIdx
                                                ? activeSectionIndex - 1
                                                : activeSectionIndex,
                                              next.length - 1
                                            );
                                      setActiveSectionIndex(newIndex);
                                      return next;
                                    })
                                  }
                                  className="text-[11px] text-red-600"
                                >
                                  Remove Section
                                </button>
                              </div>

                              <div className="flex items-center justify-between mt-1 mb-1">
                                <p className="text-[11px] text-slate-600">
                                  Questions in this section:{" "}
                                  {sectionQuestions.length}
                                </p>
                              </div>

                              <div className="space-y-2">
                                {sectionQuestions.length === 0 && (
                                  <div className="border border-dashed rounded-md px-3 py-4 flex flex-col items-center justify-center gap-2 bg-white/60">
                                    <p className="text-[11px] text-slate-500 text-center">
                                      No questions in this section yet.
                                    </p>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setCrtTestSections((prev) => {
                                          const next = [...prev];
                                          const qs = Array.isArray(
                                            next[sIdx].questions
                                          )
                                            ? [...next[sIdx].questions]
                                            : [];
                                          qs.push({
                                            text: "",
                                            options: ["", "", "", ""],
                                            correctAnswers: [],
                                            isMultiple: false,
                                          });
                                          next[sIdx] = {
                                            ...next[sIdx],
                                            questions: qs,
                                          };
                                          return next;
                                        })
                                      }
                                      className="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-[11px]"
                                    >
                                      + Add First Question
                                    </button>
                                  </div>
                                )}
                                {sectionQuestions.map((q, qIdx) => (
                                  <div
                                    key={qIdx}
                                    className="border rounded-md p-2 bg-white space-y-2"
                                  >
                                    <div className="flex items-center justify-between">
                                      <span className="text-[11px] font-medium text-slate-700">
                                        Q{qIdx + 1}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setCrtTestSections((prev) => {
                                            const next = [...prev];
                                            const qs =
                                              Array.isArray(next[sIdx].questions) &&
                                              next[sIdx].questions.length
                                                ? [...next[sIdx].questions]
                                                : [];
                                            qs.splice(qIdx, 1);
                                            next[sIdx] = {
                                              ...next[sIdx],
                                              questions: qs,
                                            };
                                            return next;
                                          })
                                        }
                                        className="text-[11px] text-red-600"
                                      >
                                        Remove
                                      </button>
                                    </div>

                                    <textarea
                                      className="w-full border rounded-md px-2 py-1 text-xs"
                                      rows={2}
                                      placeholder="Question text"
                                      value={q.text || ""}
                                      onChange={(e) =>
                                        setCrtTestSections((prev) => {
                                          const next = [...prev];
                                          const qs =
                                            Array.isArray(next[sIdx].questions) &&
                                            next[sIdx].questions.length
                                              ? [...next[sIdx].questions]
                                              : [];
                                          qs[qIdx] = {
                                            ...qs[qIdx],
                                            text: e.target.value,
                                          };
                                          next[sIdx] = {
                                            ...next[sIdx],
                                            questions: qs,
                                          };
                                          return next;
                                        })
                                      }
                                    />

                                    <div className="flex items-center gap-3 text-[11px]">
                                      <label className="inline-flex items-center gap-1">
                                        <input
                                          type="checkbox"
                                          className="w-3 h-3"
                                          checked={!!q.isMultiple}
                                          onChange={(e) =>
                                            setCrtTestSections((prev) => {
                                              const next = [...prev];
                                              const qs =
                                                Array.isArray(next[sIdx].questions) &&
                                                next[sIdx].questions.length
                                                  ? [...next[sIdx].questions]
                                                  : [];
                                              const isMultiple = e.target.checked;
                                              let correct =
                                                Array.isArray(q.correctAnswers) &&
                                                q.correctAnswers.length
                                                  ? [...q.correctAnswers]
                                                  : [];
                                              if (!isMultiple && correct.length > 1) {
                                                correct = [correct[0]];
                                              }
                                              qs[qIdx] = {
                                                ...qs[qIdx],
                                                isMultiple,
                                                correctAnswers: correct,
                                              };
                                              next[sIdx] = {
                                                ...next[sIdx],
                                                questions: qs,
                                              };
                                              return next;
                                            })
                                          }
                                        />
                                        <span>
                                          Allow multiple correct answers (otherwise
                                          single answer)
                                        </span>
                                      </label>
                                    </div>

                                    <div className="mt-1 space-y-1">
                                      <p className="text-[11px] text-slate-500">
                                        Options and correct answer(s):
                                      </p>
                                      {Array.from({ length: 4 }).map((_, optIdx) => {
                                        const optText =
                                          Array.isArray(q.options) &&
                                          q.options[optIdx]
                                            ? q.options[optIdx]
                                            : "";
                                        const correctSet = Array.isArray(
                                          q.correctAnswers
                                        )
                                          ? q.correctAnswers
                                          : [];
                                        const isChecked = correctSet.includes(
                                          optIdx
                                        );
                                        return (
                                          <div
                                            key={optIdx}
                                            className="flex items-center gap-2"
                                          >
                                            <input
                                              type="checkbox"
                                              className="w-3 h-3"
                                              checked={isChecked}
                                              onChange={() =>
                                                setCrtTestSections((prev) => {
                                                  const next = [...prev];
                                                  const qs =
                                                    Array.isArray(
                                                      next[sIdx].questions
                                                    ) && next[sIdx].questions.length
                                                      ? [...next[sIdx].questions]
                                                      : [];
                                                  const currentQ = qs[qIdx] || {
                                                    options: [],
                                                    correctAnswers: [],
                                                  };
                                                  const currentCorrect = Array.isArray(
                                                    currentQ.correctAnswers
                                                  )
                                                    ? [...currentQ.correctAnswers]
                                                    : [];

                                                  let updatedCorrect;
                                                  if (currentQ.isMultiple) {
                                                    // Toggle membership
                                                    updatedCorrect = isChecked
                                                      ? currentCorrect.filter(
                                                          (i) => i !== optIdx
                                                        )
                                                      : [...currentCorrect, optIdx];
                                                  } else {
                                                    // Single answer mode
                                                    updatedCorrect = isChecked
                                                      ? []
                                                      : [optIdx];
                                                  }

                                                  qs[qIdx] = {
                                                    ...currentQ,
                                                    correctAnswers: updatedCorrect,
                                                  };
                                                  next[sIdx] = {
                                                    ...next[sIdx],
                                                    questions: qs,
                                                  };
                                                  return next;
                                                })
                                              }
                                            />
                                            <input
                                              className="border rounded-md px-2 py-0.5 flex-1 text-xs"
                                              placeholder={`Option ${
                                                optIdx + 1
                                              }`}
                                              value={optText}
                                              onChange={(e) =>
                                                setCrtTestSections((prev) => {
                                                  const next = [...prev];
                                                  const qs =
                                                    Array.isArray(
                                                      next[sIdx].questions
                                                    ) && next[sIdx].questions.length
                                                      ? [...next[sIdx].questions]
                                                      : [];
                                                  const currentQ = qs[qIdx] || {
                                                    options: ["", "", "", ""],
                                                    correctAnswers: [],
                                                  };
                                                  const opts = Array.isArray(
                                                    currentQ.options
                                                  )
                                                    ? [...currentQ.options]
                                                    : ["", "", "", ""];
                                                  opts[optIdx] = e.target.value;
                                                  qs[qIdx] = {
                                                    ...currentQ,
                                                    options: opts,
                                                  };
                                                  next[sIdx] = {
                                                    ...next[sIdx],
                                                    questions: qs,
                                                  };
                                                  return next;
                                                })
                                              }
                                            />
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                ))}
                                {sectionQuestions.length > 0 && (
                                  <div className="pt-2 flex justify-center">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setCrtTestSections((prev) => {
                                          const next = [...prev];
                                          const qs = Array.isArray(
                                            next[sIdx].questions
                                          )
                                            ? [...next[sIdx].questions]
                                            : [];
                                          qs.push({
                                            text: "",
                                            options: ["", "", "", ""],
                                            correctAnswers: [],
                                            isMultiple: false,
                                          });
                                          next[sIdx] = {
                                            ...next[sIdx],
                                            questions: qs,
                                          };
                                          return next;
                                        })
                                      }
                                      className="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-[11px]"
                                    >
                                      + Add Question
                                    </button>
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </>
                  );
                })()}
              </div>
            )
          ) : !activeCourseId || !course ? (
            <div className="text-sm text-slate-500">
              Select a course from the left to begin editing.
            </div>
          ) : (
            <>
              {activeCourseMeta?.forkedFromCourseId ? (
                <div className="mb-5 rounded-lg border border-violet-200 bg-violet-50 p-3 sm:p-4">
                  <p className="text-sm font-semibold text-violet-900">
                    Batch copy for {activeCourseMeta.forkedForBatchName || "one batch"}
                  </p>
                  <p className="mt-1 text-xs text-violet-800">
                    Add days, practice tests or change content here — it only affects{" "}
                    {activeCourseMeta.forkedForBatchName || "this batch"}. Other batches keep the shared course.
                  </p>
                  <button
                    type="button"
                    onClick={handleRemoveBatchCopy}
                    disabled={forkBusy}
                    className="mt-3 rounded-md border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                  >
                    {forkBusy ? "Working…" : "Delete copy and use the shared course again"}
                  </button>
                </div>
              ) : activeCourseMeta && crtBatches.length > 1 ? (
                <div className="mb-5 rounded-lg border border-slate-200 bg-slate-50 p-3 sm:p-4">
                  <p className="text-sm font-semibold text-slate-800">Batch versions</p>
                  <p className="mt-1 text-xs text-slate-600">
                    This course is shared by all batches. To add days or practice for one batch only, give that
                    batch its own copy.
                  </p>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <select
                      value={forkBatchId}
                      onChange={(e) => setForkBatchId(e.target.value)}
                      className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
                    >
                      <option value="">Choose batch…</option>
                      {crtBatches
                        .filter((b) => !(activeCourseMeta.hiddenForBatchIds || []).includes(b.id))
                        .map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      onClick={handleCreateBatchCopy}
                      disabled={!forkBatchId || forkBusy}
                      className="rounded-md bg-violet-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
                    >
                      {forkBusy ? "Copying…" : "Create copy for this batch"}
                    </button>
                  </div>
                  {(activeCourseMeta.hiddenForBatchIds || []).length > 0 && (
                    <p className="mt-2 text-xs text-slate-500">
                      Already using their own copy:{" "}
                      {activeCourseMeta.hiddenForBatchIds.map((b) => batchNameById[b] || b).join(", ")}
                    </p>
                  )}
                </div>
              ) : null}

              <form onSubmit={saveCourse} className="rounded-md">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="text-sm text-slate-600">Title</label>
                    <input
                      className="w-full border rounded-md px-3 py-2"
                      value={course.title}
                      onChange={(e) =>
                        setCourse((s) => ({ ...s, title: e.target.value }))
                      }
                    />
                  </div>
                  <div>
                    <label className="text-sm text-slate-600">Course Code</label>
                    <input
                      className="w-full border rounded-md px-3 py-2"
                      value={course.courseCode}
                      onChange={(e) =>
                        setCourse((s) => ({ ...s, courseCode: e.target.value }))
                      }
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="text-sm text-slate-600">Description</label>
                    <textarea
                      rows={3}
                      className="w-full border rounded-md px-3 py-2"
                      value={course.description}
                      onChange={(e) =>
                        setCourse((s) => ({
                          ...s,
                          description: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="text-sm text-slate-600">Subject type</label>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <CourseSubjectTypeBadge
                        isNonTechnical={course.isNonTechnical === true}
                        className="text-xs px-2.5 py-1"
                      />
                      {course.sourceCourseId ? (
                        <Link
                          href={`/Admin/crt/courses/${course.sourceCourseId}`}
                          className="text-xs text-[#00448a] hover:underline"
                        >
                          Change in course settings
                        </Link>
                      ) : (
                        <span className="text-xs text-slate-500">
                          Set on the master course in CRT Manager.
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="md:col-span-2">
                    <label className="text-sm text-slate-600">
                      Syllabus (comma-separated)
                    </label>
                    <input
                      className="w-full border rounded-md px-3 py-2"
                      value={syllabusText}
                      onChange={(e) =>
                        setCourse((s) => ({ ...s, syllabus: e.target.value }))
                      }
                    />
                  </div>
                </div>
                <div className="mt-4">
                  <button
                    disabled={savingCourse}
                    className="px-4 py-2 rounded-md bg-blue-600 text-white disabled:opacity-50"
                  >
                    {savingCourse ? "Saving..." : "Save Course"}
                  </button>
                </div>
              </form>

              <div className="mt-6">
                <div className="mb-2">
                  <h3 className="font-semibold">Chapters / Days</h3>
                </div>
                <div className="space-y-2">
                  {sortedChapters.map((ch, chapterIndex) => {
                    const dayNumber = chapterIndex + 1;
                    const dayTests = progressTests.filter(
                      (t) => (t.day || 1) === dayNumber
                    );
                    const isExpanded = expandedChapterId === ch.id;
                    return (
                      <div key={ch.id} className="border rounded-lg overflow-hidden bg-white">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedChapterId((id) =>
                              id === ch.id ? null : ch.id
                            )
                          }
                          className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50 transition-colors border-b border-slate-100"
                        >
                          <span className="font-medium text-slate-800">
                            Day {dayNumber}
                            {ch.title ? `: ${ch.title}` : ""}
                          </span>
                          <span
                            className={`text-slate-500 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                            aria-hidden
                          >
                            ▼
                          </span>
                        </button>

                        {isExpanded && (
                        <div className="p-3 space-y-3 border-t-0">
                        <div className="grid grid-cols-1 md:grid-cols-9 gap-3">
                        <input
                          className="border w-full rounded-md px-3 py-2 md:col-span-9"
                          value={ch.title || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, title: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder="Title"
                        />
                        <textarea
                          rows={3}
                          className="border rounded-md px-3 py-2 w-full min-h-[80px] resize-y md:col-span-8"
                          value={ch.topics || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, topics: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder={"e.g. This chapter covers:\nTopic one\nTopic two\n..."}
                        />
                        <input
                          className="border rounded-md px-3 py-2"
                          value={ch.video || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, video: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder="Video URL"
                        />
                        <input
                          className="border rounded-md px-3 py-2"
                          value={ch.pptUrl || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, pptUrl: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder="PPT URL (Google Slides)"
                        />
                        <input
                          className="border rounded-md px-3 py-2"
                          value={ch.pdfDocument || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, pdfDocument: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder="PDF URL (Google Drive)"
                        />
                        <input
                          className="border rounded-md px-3 py-2"
                          value={ch.liveClassLink || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, liveClassLink: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder="Live Class Link"
                        />
                        <input
                          className="border rounded-md px-3 py-2"
                          value={ch.recordedClassLink || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, recordedClassLink: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder="Recorded Class Link"
                        />
                        <input
                          className="border rounded-md px-3 py-2"
                          value={ch.classDocs || ""}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, classDocs: e.target.value }
                                  : x
                              )
                            )
                          }
                          placeholder="Docs URL"
                        />
                        <input
                          type="number"
                          className="border rounded-md px-3 py-2"
                          value={ch.order}
                          onChange={(e) =>
                            setChapters((cs) =>
                              cs.map((x) =>
                                x.id === ch.id
                                  ? { ...x, order: Number(e.target.value) }
                                  : x
                              )
                            )
                          }
                          placeholder="Order"
                        />
                      </div>
                      <div className="mt-3 flex gap-2">
                        <button
                          disabled={chapterSavingId === ch.id}
                          onClick={() => updateChapter(ch)}
                          className="px-3 py-1.5 rounded-md bg-blue-600 text-white text-sm disabled:opacity-50"
                        >
                          {chapterSavingId === ch.id ? "Saving..." : "Save"}
                        </button>
                        <button
                          onClick={() => deleteChapter(ch.id)}
                          className="px-3 py-1.5 rounded-md bg-red-600 text-white text-sm"
                        >
                          Delete
                        </button>
                        {ch.pdfDocument && (
                          <a
                            href={ch.pdfDocument}
                            target="_blank"
                            rel="noreferrer"
                            className="px-3 py-1.5 rounded-md bg-slate-100 text-sm"
                          >
                            View PDF
                          </a>
                        )}
                        {ch.liveClassLink && (
                          <a
                            href={ch.liveClassLink}
                            target="_blank"
                            rel="noreferrer"
                            className="px-3 py-1.5 rounded-md bg-slate-100 text-sm"
                          >
                            Live Link
                          </a>
                        )}
                        {ch.recordedClassLink && (
                          <a
                            href={ch.recordedClassLink}
                            target="_blank"
                            rel="noreferrer"
                            className="px-3 py-1.5 rounded-md bg-slate-100 text-sm"
                          >
                            Recorded Video
                          </a>
                        )}
                      </div>

                      {/* Day-wise progress tests for this chapter */}
                      <div className="mt-4 border-t pt-3">
                        <div className="flex items-center justify-between mb-2">
                          <h4 className="text-sm font-semibold text-slate-800">
                            Progress Tests for Day {dayNumber}
                          </h4>
                        </div>
                          {loadingProgressTests ? (
                            <p className="text-xs text-slate-500">
                              Loading progress tests...
                            </p>
                          ) : dayTests.length === 0 ? (
                            <div className="space-y-2">
                              <p className="text-xs text-slate-500 italic">
                                No progress tests mapped to this day.
                                You can add one here:
                              </p>
                              <div className="flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    addProgressTestForDay(dayNumber, "mcq")
                                  }
                                  className="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs hover:bg-emerald-700"
                                >
                                  + Add MCQ Test
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    addProgressTestForDay(dayNumber, "coding")
                                  }
                                  className="px-3 py-1.5 rounded-md bg-purple-600 text-white text-xs hover:bg-purple-700"
                                >
                                  + Add Coding Test
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-2">
                              {dayTests.map((test) => (
                                <div
                                  key={test.id}
                                  className="border rounded-md p-2 bg-slate-50"
                                >
                                  {editingTestId === test.id ? (
                                    <div className="space-y-2">
                                      <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
                                        <input
                                          className="border rounded-md px-2 py-1 text-xs"
                                          value={editingTest?.title || ""}
                                          onChange={(e) =>
                                            setEditingTest((s) => ({
                                              ...s,
                                              title: e.target.value,
                                            }))
                                          }
                                          placeholder="Title"
                                        />
                                        <input
                                          type="date"
                                          className="border rounded-md px-2 py-1 text-xs"
                                          value={editingTest?.dueDate || ""}
                                          onChange={(e) =>
                                            setEditingTest((s) => ({
                                              ...s,
                                              dueDate: e.target.value,
                                            }))
                                          }
                                        />
                                        <input
                                          type="number"
                                          className="border rounded-md px-2 py-1 text-xs"
                                          value={editingTest?.day || dayNumber}
                                          onChange={(e) =>
                                            setEditingTest((s) => ({
                                              ...s,
                                              day: Number(e.target.value) || 1,
                                            }))
                                          }
                                          placeholder="Day"
                                        />
                                        <select
                                          className="border rounded-md px-2 py-1 text-xs"
                                          value={editingTest?.type || "mcq"}
                                          onChange={(e) =>
                                            setEditingTest((s) => ({
                                              ...s,
                                              type: e.target.value,
                                            }))
                                          }
                                        >
                                          <option value="mcq">MCQ</option>
                                          <option value="coding">Coding</option>
                                        </select>
                                      </div>
                                      <div className="flex gap-2">
                                        <button
                                          type="button"
                                          onClick={saveProgressTestMeta}
                                          className="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs"
                                        >
                                          Save
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setEditingTestId(null);
                                            setEditingTest(null);
                                          }}
                                          className="px-3 py-1.5 rounded-md bg-slate-400 text-white text-xs"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="space-y-1">
                                      <div className="flex items-center justify-between">
                                        <div>
                                          <div className="flex items-center gap-2">
                                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                                              Day {test.day || dayNumber}
                                            </span>
                                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-purple-200 text-purple-800">
                                              {test.type === "coding"
                                                ? "Coding"
                                                : "MCQ"}
                                            </span>
                                          </div>
                                          <p className="text-xs font-medium mt-1">
                                            {test.title ||
                                              test.name ||
                                              "Untitled Progress Test"}
                                          </p>
                                          {test.dueDate && (
                                            <p className="text-[11px] text-slate-500">
                                              Due: {test.dueDate}
                                            </p>
                                          )}
                                        </div>
                                        <div className="flex flex-col gap-1 items-end">
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setEditingTestId(test.id);
                                              setEditingTest({
                                                title:
                                                  test.title ||
                                                  test.name ||
                                                  "",
                                                dueDate: test.dueDate || "",
                                                day: test.day || dayNumber,
                                                type: test.type || "mcq",
                                              });
                                            }}
                                            className="px-2 py-1 rounded-md bg-yellow-500 text-white text-[11px]"
                                          >
                                            Edit Meta
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              deleteProgressTest(test.id)
                                            }
                                            className="px-2 py-1 rounded-md bg-red-600 text-white text-[11px]"
                                          >
                                            Delete
                                          </button>
                                        </div>
                                      </div>

                                      <div className="mt-2">
                                        <button
                                          type="button"
                                          onClick={() => {
                                            if (questionEditTestId === test.id) {
                                              setQuestionEditTestId(null);
                                              setQuestionDrafts([]);
                                              setMcqUploadPreview(null);
                                              setMcqUploadInfo("");
                                            } else {
                                              setQuestionEditTestId(test.id);
                                              setQuestionDrafts(
                                                Array.isArray(test.questions)
                                                  ? test.questions
                                                  : []
                                              );
                                              setMcqUploadPreview(null);
                                              setMcqUploadInfo("");
                                            }
                                          }}
                                          className="px-2 py-1 rounded-md bg-slate-200 text-slate-800 text-[11px]"
                                        >
                                          {questionEditTestId === test.id
                                            ? "Close Questions Editor"
                                            : "Edit / Add Questions"}
                                        </button>
                                      </div>

                                      {questionEditTestId === test.id && (
                                        <div className="mt-2 border-t pt-2 space-y-2">
                                          <p className="text-[11px] font-semibold text-slate-700">
                                            Questions ({questionDrafts.length})
                                          </p>

                                          {(test.type || "mcq") !== "coding" && (
                                            <div className="rounded-md border border-emerald-200 bg-emerald-50/60 p-2 space-y-2">
                                              <div className="flex flex-wrap items-start justify-between gap-2">
                                                <div>
                                                  <p className="text-[11px] font-semibold text-emerald-900">
                                                    Upload CSV / Excel (MCQs)
                                                  </p>
                                                  <p className="text-[10px] text-emerald-800 mt-0.5 leading-relaxed">
                                                    Columns:{" "}
                                                    <strong>question</strong>,{" "}
                                                    <strong>option1–option4</strong>{" "}
                                                    (or Option A–D),{" "}
                                                    <strong>answer</strong> (option
                                                    text, A–D, or 1–4; comma for
                                                    multiple). Optional:{" "}
                                                    <strong>description</strong>.
                                                  </p>
                                                </div>
                                                <button
                                                  type="button"
                                                  onClick={downloadDayMcqSampleCsv}
                                                  className="text-[10px] px-2 py-1 rounded bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100"
                                                >
                                                  Download sample CSV
                                                </button>
                                              </div>
                                              <input
                                                ref={mcqFileInputRef}
                                                type="file"
                                                accept=".csv,.xlsx,.xls"
                                                disabled={mcqUploading}
                                                onChange={handleDayMcqFileChange}
                                                className="block w-full text-[11px] file:mr-2 file:rounded file:border-0 file:bg-emerald-600 file:px-2 file:py-1 file:text-white file:text-[11px] file:cursor-pointer"
                                              />
                                              {mcqUploadInfo && (
                                                <p className="text-[10px] text-emerald-900 bg-white/80 border border-emerald-200 rounded px-2 py-1">
                                                  {mcqUploadInfo}
                                                </p>
                                              )}
                                              {mcqUploadPreview?.errors?.length >
                                                0 && (
                                                <ul className="text-[10px] text-amber-800 list-disc pl-4 max-h-20 overflow-y-auto">
                                                  {mcqUploadPreview.errors
                                                    .slice(0, 8)
                                                    .map((err, i) => (
                                                      <li key={i}>{err}</li>
                                                    ))}
                                                </ul>
                                              )}
                                              {mcqUploadPreview?.questions
                                                ?.length > 0 && (
                                                <div className="space-y-2">
                                                  <p className="text-[10px] font-semibold text-slate-700">
                                                    Verify preview (
                                                    {
                                                      mcqUploadPreview.questions
                                                        .length
                                                    }
                                                    )
                                                  </p>
                                                  <div className="max-h-48 overflow-y-auto space-y-2 bg-white rounded border p-2">
                                                    {mcqUploadPreview.questions.map(
                                                      (q, qi) => (
                                                        <div
                                                          key={qi}
                                                          className="border rounded px-2 py-1.5 text-[10px]"
                                                        >
                                                          <p className="font-medium text-slate-800">
                                                            Q{qi + 1}. {q.question}
                                                          </p>
                                                          {q._uploadWarning ? (
                                                            <p className="text-amber-700 mt-0.5">
                                                              {q._uploadWarning}
                                                            </p>
                                                          ) : null}
                                                          <ul className="mt-1 space-y-0.5">
                                                            {(q.options || []).map(
                                                              (opt, oi) => {
                                                                if (!String(opt || "").trim())
                                                                  return null;
                                                                const ok =
                                                                  Array.isArray(
                                                                    q.correctAnswers
                                                                  ) &&
                                                                  q.correctAnswers.includes(
                                                                    oi
                                                                  );
                                                                return (
                                                                  <li
                                                                    key={oi}
                                                                    className={
                                                                      ok
                                                                        ? "text-emerald-700 font-semibold"
                                                                        : "text-slate-600"
                                                                    }
                                                                  >
                                                                    {String.fromCharCode(
                                                                      65 + oi
                                                                    )}
                                                                    . {opt}
                                                                    {ok
                                                                      ? " ✓"
                                                                      : ""}
                                                                  </li>
                                                                );
                                                              }
                                                            )}
                                                          </ul>
                                                        </div>
                                                      )
                                                    )}
                                                  </div>
                                                  <div className="flex flex-wrap gap-2">
                                                    <button
                                                      type="button"
                                                      onClick={() =>
                                                        applyDayMcqUpload("append")
                                                      }
                                                      className="px-2 py-1 rounded-md bg-emerald-600 text-white text-[11px]"
                                                    >
                                                      Attach to editor
                                                    </button>
                                                    <button
                                                      type="button"
                                                      onClick={() => {
                                                        if (
                                                          questionDrafts.length &&
                                                          !confirm(
                                                            "Replace all current questions with the uploaded ones?"
                                                          )
                                                        )
                                                          return;
                                                        applyDayMcqUpload("replace");
                                                      }}
                                                      className="px-2 py-1 rounded-md bg-blue-600 text-white text-[11px]"
                                                    >
                                                      Replace all
                                                    </button>
                                                    <button
                                                      type="button"
                                                      onClick={() => {
                                                        setMcqUploadPreview(null);
                                                        setMcqUploadInfo("");
                                                      }}
                                                      className="px-2 py-1 rounded-md bg-slate-400 text-white text-[11px]"
                                                    >
                                                      Cancel preview
                                                    </button>
                                                  </div>
                                                </div>
                                              )}
                                            </div>
                                          )}

                                          <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
                                            {questionDrafts.map((q, qIndex) => (
                                              <div
                                                key={qIndex}
                                                className="bg-white rounded border px-2 py-2 space-y-1"
                                              >
                                                <div className="flex justify-between items-center">
                                                  <span className="text-[11px] font-medium text-slate-800">
                                                    Q{qIndex + 1} •{" "}
                                                    {(q.type || test.type || "mcq").toUpperCase()}
                                                  </span>
                                                  <button
                                                    type="button"
                                                    onClick={() => {
                                                      const next = questionDrafts.filter(
                                                        (_qq, idx) => idx !== qIndex
                                                      );
                                                      setQuestionDrafts(next);
                                                    }}
                                                    className="text-[11px] text-red-600"
                                                  >
                                                    Remove
                                                  </button>
                                                </div>

                                                {(q.type || test.type) !== "coding" && (
                                                  <div className="space-y-1">
                                                    <textarea
                                                      className="border rounded px-2 py-1 w-full text-[11px]"
                                                      rows={2}
                                                      placeholder="Question text"
                                                      value={q.question || ""}
                                                      onChange={(e) => {
                                                        const next = [...questionDrafts];
                                                        next[qIndex] = {
                                                          ...next[qIndex],
                                                          type: "mcq",
                                                          question: e.target.value,
                                                        };
                                                        setQuestionDrafts(next);
                                                      }}
                                                    />
                                                    {q._uploadWarning ? (
                                                      <p className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5">
                                                        {q._uploadWarning}
                                                      </p>
                                                    ) : null}
                                                    <p className="text-[10px] text-slate-500">
                                                      Options & correct answers:
                                                    </p>
                                                    {Array.from(
                                                      {
                                                        length: Math.min(
                                                          6,
                                                          Math.max(
                                                            4,
                                                            Array.isArray(q.options)
                                                              ? q.options.length
                                                              : 4
                                                          )
                                                        ),
                                                      },
                                                      (_, optIdx) =>
                                                        q.options?.[optIdx] ?? ""
                                                    ).map((opt, optIdx) => (
                                                      <div
                                                        key={optIdx}
                                                        className="flex items-center gap-1 mb-0.5"
                                                      >
                                                        <input
                                                          type="checkbox"
                                                          className="w-3 h-3"
                                                          checked={Array.isArray(
                                                            q.correctAnswers
                                                          )
                                                            ? q.correctAnswers.includes(
                                                                optIdx
                                                              )
                                                            : false}
                                                          onChange={() => {
                                                            const next = [...questionDrafts];
                                                            const current =
                                                              Array.isArray(
                                                                next[qIndex]
                                                                  .correctAnswers
                                                              )
                                                                ? [
                                                                    ...next[qIndex]
                                                                      .correctAnswers,
                                                                  ]
                                                                : [];
                                                            const exists =
                                                              current.includes(
                                                                optIdx
                                                              );
                                                            next[qIndex] = {
                                                              ...next[qIndex],
                                                              type: "mcq",
                                                              correctAnswers: exists
                                                                ? current.filter(
                                                                    (i) => i !== optIdx
                                                                  )
                                                                : [...current, optIdx],
                                                            };
                                                            setQuestionDrafts(next);
                                                          }}
                                                        />
                                                        <input
                                                          className="border rounded px-2 py-0.5 flex-1 text-[11px]"
                                                          placeholder={`Option ${
                                                            optIdx + 1
                                                          }`}
                                                          value={opt}
                                                          onChange={(e) => {
                                                            const next = [...questionDrafts];
                                                            const opts =
                                                              Array.isArray(
                                                                next[qIndex].options
                                                              )
                                                                ? [
                                                                    ...next[qIndex]
                                                                      .options,
                                                                  ]
                                                                : [];
                                                            opts[optIdx] =
                                                              e.target.value;
                                                            next[qIndex] = {
                                                              ...next[qIndex],
                                                              type: "mcq",
                                                              options: opts,
                                                            };
                                                            setQuestionDrafts(next);
                                                          }}
                                                        />
                                                      </div>
                                                    ))}
                                                  </div>
                                                )}

                                                {(q.type || test.type) === "coding" && (
                                                  <div className="space-y-1">
                                                    <input
                                                      className="border rounded px-2 py-1 w-full text-[11px]"
                                                      placeholder="Coding question title"
                                                      value={q.question || ""}
                                                      onChange={(e) => {
                                                        const next = [...questionDrafts];
                                                        next[qIndex] = {
                                                          ...next[qIndex],
                                                          type: "coding",
                                                          question: e.target.value,
                                                        };
                                                        setQuestionDrafts(next);
                                                      }}
                                                    />
                                                    <textarea
                                                      className="border rounded px-2 py-1 w-full text-[11px] font-mono"
                                                      rows={3}
                                                      placeholder="Description"
                                                      value={q.description || ""}
                                                      onChange={(e) => {
                                                        const next = [...questionDrafts];
                                                        next[qIndex] = {
                                                          ...next[qIndex],
                                                          type: "coding",
                                                          description: e.target.value,
                                                        };
                                                        setQuestionDrafts(next);
                                                      }}
                                                    />
                                                    <p className="text-[10px] text-slate-500 mt-1">
                                                      Test cases:
                                                    </p>
                                                    {Array.isArray(q.testCases) &&
                                                      q.testCases.map(
                                                        (tc, tcIdx) => (
                                                          <div
                                                            key={tcIdx}
                                                            className="border rounded px-2 py-1 mb-1 bg-slate-50"
                                                          >
                                                            <p className="text-[10px] font-medium">
                                                              Test Case {tcIdx + 1}
                                                            </p>
                                                            <textarea
                                                              className="border rounded px-2 py-1 w-full text-[10px] font-mono mb-1"
                                                              rows={2}
                                                              placeholder="Input"
                                                              value={tc.input || ""}
                                                              onChange={(e) => {
                                                                const next = [...questionDrafts];
                                                                const tcs =
                                                                  Array.isArray(
                                                                    next[qIndex]
                                                                      .testCases
                                                                  )
                                                                    ? [
                                                                        ...next[
                                                                          qIndex
                                                                        ].testCases,
                                                                      ]
                                                                    : [];
                                                                tcs[tcIdx] = {
                                                                  ...tcs[tcIdx],
                                                                  input:
                                                                    e.target
                                                                      .value,
                                                                };
                                                                next[qIndex] = {
                                                                  ...next[qIndex],
                                                                  type: "coding",
                                                                  testCases: tcs,
                                                                };
                                                                setQuestionDrafts(
                                                                  next
                                                                );
                                                              }}
                                                            />
                                                            <textarea
                                                              className="border rounded px-2 py-1 w-full text-[10px] font-mono"
                                                              rows={2}
                                                              placeholder="Expected Output"
                                                              value={
                                                                tc.expectedOutput ||
                                                                ""
                                                              }
                                                              onChange={(e) => {
                                                                const next = [...questionDrafts];
                                                                const tcs =
                                                                  Array.isArray(
                                                                    next[qIndex]
                                                                      .testCases
                                                                  )
                                                                    ? [
                                                                        ...next[
                                                                          qIndex
                                                                        ].testCases,
                                                                      ]
                                                                    : [];
                                                                tcs[tcIdx] = {
                                                                  ...tcs[tcIdx],
                                                                  expectedOutput:
                                                                    e.target
                                                                      .value,
                                                                };
                                                                next[qIndex] = {
                                                                  ...next[qIndex],
                                                                  type: "coding",
                                                                  testCases: tcs,
                                                                };
                                                                setQuestionDrafts(
                                                                  next
                                                                );
                                                              }}
                                                            />
                                                          </div>
                                                        )
                                                      )}
                                                    <button
                                                      type="button"
                                                      onClick={() => {
                                                        const next = [...questionDrafts];
                                                        const tcs =
                                                          Array.isArray(
                                                            next[qIndex].testCases
                                                          )
                                                            ? [
                                                                ...next[qIndex]
                                                                  .testCases,
                                                              ]
                                                            : [];
                                                        tcs.push({
                                                          input: "",
                                                          expectedOutput: "",
                                                        });
                                                        next[qIndex] = {
                                                          ...next[qIndex],
                                                          type: "coding",
                                                          testCases: tcs,
                                                        };
                                                        setQuestionDrafts(next);
                                                      }}
                                                      className="mt-1 px-2 py-0.5 rounded-md bg-blue-500 text-white text-[10px]"
                                                    >
                                                      Add Test Case
                                                    </button>
                                                  </div>
                                                )}
                                              </div>
                                            ))}
                                          </div>

                                          <div className="flex gap-2 mt-1">
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setQuestionDrafts((prev) => [
                                                  ...prev,
                                                  {
                                                    type: "mcq",
                                                    question: "",
                                                    options: ["", "", "", ""],
                                                    correctAnswers: [],
                                                  },
                                                ]);
                                              }}
                                              className="px-2 py-1 rounded-md bg-green-500 text-white text-[11px]"
                                            >
                                              + MCQ Question
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setQuestionDrafts((prev) => [
                                                  ...prev,
                                                  {
                                                    type: "coding",
                                                    question: "",
                                                    description: "",
                                                    testCases: [],
                                                  },
                                                ]);
                                              }}
                                              className="px-2 py-1 rounded-md bg-purple-500 text-white text-[11px]"
                                            >
                                              + Coding Question
                                            </button>
                                            <button
                                              type="button"
                                              onClick={saveTestQuestions}
                                              className="ml-auto px-3 py-1.5 rounded-md bg-emerald-600 text-white text-[11px]"
                                            >
                                              Save All Questions
                                            </button>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                        </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {showAddChapterForm ? (
                <form onSubmit={addChapter} className="mt-6 border-t pt-4 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <h4 className="font-medium">Add Chapter</h4>
                    <button
                      type="button"
                      onClick={() => setShowAddChapterForm(false)}
                      className="text-sm text-slate-600 hover:text-slate-900"
                    >
                      Cancel
                    </button>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-9 gap-3">
                    <input
                      className="border w-full rounded-md px-3 py-2 md:col-span-9"
                      value={newChapter.title}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, title: e.target.value }))
                      }
                      placeholder="Title"
                    />
                    <textarea
                      rows={3}
                      className="border rounded-md px-3 py-2 w-full min-h-[80px] resize-y md:col-span-8"
                      value={newChapter.topics}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, topics: e.target.value }))  
                      }
                      placeholder={"e.g. This chapter covers:\nTopic one\nTopic two\n..."}
                    />
                    <input
                      className="border rounded-md px-3 py-2"
                      value={newChapter.video}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, video: e.target.value }))
                      }
                      placeholder="Video URL"
                    />
                    <input
                      className="border rounded-md px-3 py-2"
                      value={newChapter.pptUrl}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, pptUrl: e.target.value }))
                      }
                      placeholder="PPT URL (Google Slides)"
                    />
                    <input
                      className="border rounded-md px-3 py-2"
                      value={newChapter.pdfDocument}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, pdfDocument: e.target.value }))
                      }
                      placeholder="PDF URL (Google Drive)"
                    />
                    <input
                      className="border rounded-md px-3 py-2"
                      value={newChapter.liveClassLink}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, liveClassLink: e.target.value }))
                      }
                      placeholder="Live Class Link"
                    />
                    <input
                      className="border rounded-md px-3 py-2"
                      value={newChapter.recordedClassLink}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, recordedClassLink: e.target.value }))
                      }
                      placeholder="Recorded Class Link"
                    />
                    <input
                      className="border rounded-md px-3 py-2"
                      value={newChapter.classDocs}
                      onChange={(e) =>
                        setNewChapter((s) => ({ ...s, classDocs: e.target.value }))
                      }
                      placeholder="Docs URL"
                    />
                    <input
                      type="number"
                      className="border rounded-md px-3 py-2"
                      value={sortChaptersByOrder(chapters).length + 1}
                      readOnly
                      aria-label="New chapter day number"
                      placeholder="Day"
                    />
                  </div>
                  <div>
                    <button
                      disabled={chapterSavingId === "new"}
                      className="px-4 py-2 rounded-md bg-emerald-600 text-white disabled:opacity-50"
                    >
                      {chapterSavingId === "new" ? "Adding..." : "Add Chapter"}
                    </button>
                  </div>
                </form>
                ) : (
                  <div className="mt-4 pt-4 border-t">
                    <button
                      type="button"
                      onClick={() => {
                        setNewChapter((s) => ({
                          ...s,
                          order: chapters.length + 1,
                        }));
                        setShowAddChapterForm(true);
                      }}
                      className="px-4 py-2 rounded-md bg-emerald-600 text-white text-sm hover:bg-emerald-700"
                    >
                      + Add Chapter
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {showCreateCrtTestModal && (
        <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-lg shadow-lg w-full max-w-md">
            <div className="flex items-center justify-between px-4 py-3 border-b">
              <h3 className="text-sm font-semibold">
                {editingCrtTestId ? "Edit CRT Test" : "Create CRT Test"}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowCreateCrtTestModal(false);
                  setEditingCrtTestId("");
                  setNewCrtTest({ name: "", durationMinutes: "" });
                }}
                className="text-slate-500 hover:text-slate-700 text-sm"
              >
                ✕
              </button>
            </div>
            <form
              onSubmit={createOrUpdateCrtTest}
              className="px-4 py-3 space-y-3"
            >
              <div className="space-y-1">
                <label className="text-xs text-slate-600">Test name</label>
                <input
                  type="text"
                  className="w-full border rounded-md px-3 py-2 text-sm"
                  value={newCrtTest.name}
                  onChange={(e) =>
                    setNewCrtTest((s) => ({ ...s, name: e.target.value }))
                  }
                  placeholder="e.g., CRT Full-Length Test 1"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-600">
                  Duration (minutes)
                </label>
                <input
                  type="number"
                  min="0"
                  className="w-full border rounded-md px-3 py-2 text-sm"
                  value={newCrtTest.durationMinutes}
                  onChange={(e) =>
                    setNewCrtTest((s) => ({
                      ...s,
                      durationMinutes: e.target.value,
                    }))
                  }
                  placeholder="e.g., 90"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateCrtTestModal(false);
                    setEditingCrtTestId("");
                    setNewCrtTest({ name: "", durationMinutes: "" });
                  }}
                  className="px-3 py-1.5 rounded-md bg-slate-100 text-xs hover:bg-slate-200"
                  disabled={creatingCrtTest}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingCrtTest || !newCrtTest.name.trim()}
                  className="px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs disabled:opacity-50"
                >
                  {creatingCrtTest
                    ? editingCrtTestId
                      ? "Saving..."
                      : "Creating..."
                    : editingCrtTestId
                    ? "Save"
                    : "Create"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
