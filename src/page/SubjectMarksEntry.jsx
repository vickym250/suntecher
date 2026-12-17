import React, { useState, useEffect } from "react";
import { db } from "../firebase";
import { collection, query, where, getDocs, onSnapshot, doc, runTransaction, serverTimestamp } from "firebase/firestore";
import { toast, Toaster } from "react-hot-toast";
import { ArrowLeft, Save } from "lucide-react";
import { useNavigate } from "react-router-dom";

const examTypes = ["Quarterly", "Half-Yearly", "Annual"];
const sessionsList = ["2024-25", "2025-26", "2026-27", "2027-28"];
const CLASSES = ["Nursery", "LKG", "UKG", "Class 1", "Class 2", "Class 3", "Class 4", "Class 5", "Class 6", "Class 7", "Class 8"];
const JUNIOR = ["Hindi", "English", "Math", "Rhymes", "Art"];
const SENIOR = ["English", "Hindi", "Math", "Science", "S.St", "Computer", "Urdu/Sanskrit", "GK", "Art"];
const subjectsFor = (c) => (["Nursery", "LKG", "UKG"].includes(c) ? JUNIOR : SENIOR);

// Purane spellings ko match karne ke liye (aapke result page jaisa)
const normalize = (s = "") => String(s).toLowerCase().replace(/[^a-z]/g, "");
const ALIASES = [
  ["english", "eng"], ["hindi"], ["math", "maths", "mathematics", "mathematic"],
  ["science", "sci", "generalscience", "gsci", "gs", "gsc", "gscience", "gensci", "gensc"],
  ["sst", "ssc", "ss", "socialscience", "socialstudies", "sosc", "socialsci", "sscience", "sstudies"],
  ["computer", "computers", "computerscience", "comp"], ["urdu", "sanskrit", "sanskriturdu", "urdusanskrit"],
  ["gk", "generalknowledge", "genknowledge", "gknowledge"], ["art", "arts", "drawing", "artcraft", "artandcraft"],
  ["rhymes", "rhyme"],
];
const slotOf = (n) => ALIASES.findIndex((a) => a.includes(normalize(n)));
const sameSub = (a, b) => normalize(a) === normalize(b) || (slotOf(a) !== -1 && slotOf(a) === slotOf(b));
const byRoll = (a, b) => (parseInt(a.examRollNo) || 0) - (parseInt(b.examRollNo) || 0);

const saved = (key, fallback, allowed) => {
  try {
    const v = localStorage.getItem("mobileFinalResult_" + key);
    return allowed.includes(v) ? v : fallback;
  } catch {
    return fallback;
  }
};

export default function SubjectMarksEntry() {
  const navigate = useNavigate();
  const [session, setSession] = useState(() => saved("session", "2025-26", sessionsList));
  const [cls, setCls] = useState(() => saved("cls", CLASSES[0], CLASSES));
  const [exam, setExam] = useState(() => saved("exam", "Annual", examTypes));
  const [subject, setSubject] = useState(() => subjectsFor(cls)[0]);
  const [students, setStudents] = useState(null);
  const [results, setResults] = useState(null);
  const [edits, setEdits] = useState({}); // { studentId: value }
  const [maxInput, setMaxInput] = useState(null);
  const [saving, setSaving] = useState(false);

  const isArt = sameSub(subject, "Art");

  useEffect(() => {
    try {
      localStorage.setItem("mobileFinalResult_session", session);
      localStorage.setItem("mobileFinalResult_cls", cls);
      localStorage.setItem("mobileFinalResult_exam", exam);
    } catch {}
  }, [session, cls, exam]);

  // Sirf selected class ke students
  useEffect(() => {
    let cancelled = false;
    setStudents(null);
    getDocs(query(collection(db, "students"), where("className", "==", cls), where("session", "==", session)))
      .then((snap) => {
        if (cancelled) return;
        setStudents(snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((s) => !s.deletedAt).sort(byRoll));
      })
      .catch(() => toast.error("Students load nahi hue"));
    return () => { cancelled = true; };
  }, [cls, session]);

  useEffect(() => {
    setResults(null);
    const q = query(
      collection(db, "examResults"),
      where("className", "==", cls), where("exam", "==", exam),
      where("session", "==", session), where("delete_at", "==", null)
    );
    return onSnapshot(
      q,
      (snap) => setResults(snap.docs.map((d) => ({ ...d.data(), id: d.id }))),
      () => toast.error("Results load nahi hue")
    );
  }, [cls, exam, session]);

  const resultOf = (id) => (results || []).find((r) => String(r.studentId) === String(id));
  const rowOf = (id) => resultOf(id)?.rows?.find((r) => sameSub(r.subject, subject));

  const savedValue = (id) => {
    const r = rowOf(id);
    if (!r || r.pending) return "";
    return isArt ? r.grade || "" : String(r.marks ?? "");
  };
  const valueOf = (id) => edits[id] ?? savedValue(id);

  const savedMax = (students || [])
    .map((s) => rowOf(s.id))
    .find((r) => r && !r.pending && Number(r.total) > 0)?.total;
  const maxMarks = maxInput ?? String(savedMax ?? 100);

  const isWrong = (v) => !isArt && v !== "" && (Number(v) < 0 || Number(v) > Number(maxMarks));

  // Class / exam / subject badalne se pehle unsaved marks ka dhyan
  const change = (setter, value) => {
    if (Object.keys(edits).length && !window.confirm("Marks save nahi hue. Phir bhi badlein?")) return;
    setEdits({});
    setMaxInput(null);
    setter(value);
  };

  const changeClass = (c) =>
    change((v) => {
      setCls(v);
      if (!subjectsFor(v).includes(subject)) setSubject(subjectsFor(v)[0]);
    }, c);

  const saveAll = async () => {
    const max = Number(maxMarks);
    if (!isArt && !(max > 0)) return toast.error("Poornank sahi daalein");
    if (students.some((s) => isWrong(valueOf(s.id)))) return toast.error("Laal wale marks theek karein");

    // Jinke marks badle hain, ya poornank badla hai
    const targets = students.filter((s) => {
      if (edits[s.id] !== undefined && (edits[s.id] !== savedValue(s.id))) return true;
      const r = rowOf(s.id);
      return !isArt && r && !r.pending && Number(r.total) !== max;
    });
    if (!targets.length) return toast("Koi badlav nahi hai");

    setSaving(true);
    try {
      let nextSr = Math.max(results.length, ...results.map((r) => Number(r.srNo) || 0));

      await runTransaction(db, async (tx) => {
        const refs = targets.map((s) =>
          doc(db, "examResults", resultOf(s.id)?.id || `${session}_${cls}_${exam}_${s.id}`)
        );
        const snaps = [];
        for (const ref of refs) snaps.push(await tx.get(ref)); // pehle saare reads

        targets.forEach((s, i) => {
          const old = snaps[i].exists() && !snaps[i].data().delete_at ? snaps[i].data() : null;
          const value = valueOf(s.id);
          const newRow = {
            subject,
            total: isArt ? 0 : max,
            marks: isArt ? 0 : Number(value) || 0,
            ...(isArt ? { grade: value } : {}),
            ...(value === "" ? { pending: true } : {}),
          };

          const rows = old?.rows
            ? [...old.rows]
            : subjectsFor(cls).map((sub) => ({
                subject: sub,
                total: sameSub(sub, "Art") ? 0 : isArt ? 100 : max,
                marks: 0,
                pending: true,
              }));
          const at = rows.findIndex((r) => sameSub(r.subject, subject));
          if (at === -1) rows.push(newRow);
          else rows[at] = { ...newRow, subject: rows[at].subject };

          if (old) {
            tx.update(refs[i], { rows, updatedAt: serverTimestamp() });
          } else {
            const { id, rows: _r, srNo, createdAt, updatedAt, delete_at, studentId, exam: _e, ...data } = s;
            tx.set(refs[i], {
              ...data,
              studentId: String(s.id),
              name: s.name || "",
              className: cls,
              session,
              exam,
              examRollNo: s.examRollNo || "",
              roll: s.examRollNo || "",
              rows,
              srNo: ++nextSr,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
              delete_at: null,
            });
          }
        });
      });

      setEdits({});
      setMaxInput(null);
      toast.success(`${targets.length} bachchon ke marks save ho gaye`);
    } catch (err) {
      console.error(err);
      toast.error("Save nahi hua, dobara try karein");
    } finally {
      setSaving(false);
    }
  };

  // Enter dabane par agle bachche par
  const goNext = (e, i) => {
    if (e.key === "Enter") document.getElementById(`m-${i + 1}`)?.focus();
  };

  const ready = students && results;
  const field = "w-full mt-1 bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm font-bold text-slate-800 outline-none focus:border-indigo-500";

  return (
    <div className="min-h-screen bg-slate-50 pb-28">
      <Toaster position="top-center" />

      <div className="sticky top-0 z-40 bg-white border-b shadow-sm p-3 space-y-3">
        <div className="flex items-center gap-3">
          <button aria-label="Wapas" onClick={() => change(() => navigate("/"))} className="p-2 bg-slate-100 rounded-full">
            <ArrowLeft size={18} />
          </button>
          <h1 className="flex-1 font-black text-slate-800">Subject Marks Entry</h1>
          <select value={session} onChange={(e) => change(setSession, e.target.value)} className="text-xs font-bold bg-slate-100 rounded-lg p-2">
            {sessionsList.map((s) => <option key={s}>{s}</option>)}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-2 text-xs font-bold text-slate-500">
          <label>Class
            <select value={cls} onChange={(e) => changeClass(e.target.value)} className={field}>
              {CLASSES.map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
          <label>Subject
            <select value={subject} onChange={(e) => change(setSubject, e.target.value)} className={field}>
              {subjectsFor(cls).map((s) => <option key={s}>{s}</option>)}
            </select>
          </label>
          <label>Exam
            <select value={exam} onChange={(e) => change(setExam, e.target.value)} className={field}>
              {examTypes.map((x) => <option key={x}>{x}</option>)}
            </select>
          </label>
          <label>Poornank
            <input type="number" inputMode="numeric" disabled={isArt} value={isArt ? "" : maxMarks}
              placeholder={isArt ? "Grade" : ""} onChange={(e) => setMaxInput(e.target.value)} className={field} />
          </label>
        </div>
      </div>

      <div className="p-3">
        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="flex gap-3 px-3 py-2 bg-slate-800 text-white text-xs font-bold">
            <span className="w-12">Roll</span>
            <span className="flex-1">Name</span>
            <span className="w-20 text-center truncate">{subject}</span>
          </div>

          {!ready && <p className="p-6 text-center text-sm text-slate-400">Load ho raha hai...</p>}
          {ready && !students.length && <p className="p-6 text-center text-sm text-slate-400">Is class aur session mein koi student nahi hai.</p>}

          {ready && students.map((s, i) => {
            const value = valueOf(s.id);
            const box = `w-20 text-center rounded-lg border py-2 font-bold outline-none focus:border-indigo-500 ${isWrong(value) ? "border-red-500 bg-red-50 text-red-600" : "border-slate-200 bg-slate-50"}`;
            const set = (v) => setEdits((p) => ({ ...p, [s.id]: v }));
            return (
              <div key={s.id} className="flex items-center gap-3 px-3 py-2 border-t border-slate-100">
                <span className="w-12 font-bold text-slate-500">{s.examRollNo || "-"}</span>
                <span className="flex-1 text-sm font-bold text-slate-800 uppercase">{s.name}</span>
                {isArt ? (
                  <select value={value} onChange={(e) => set(e.target.value)} className={box}>
                    <option value="">-</option>
                    <option>A</option><option>B</option><option>C</option>
                  </select>
                ) : (
                  <input id={`m-${i}`} type="number" inputMode="numeric" enterKeyHint="next" value={value}
                    onChange={(e) => set(e.target.value)} onKeyDown={(e) => goNext(e, i)}
                    onWheel={(e) => e.target.blur()} className={box} />
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="fixed bottom-0 left-0 right-0 p-3 bg-white border-t">
        <button onClick={saveAll} disabled={saving || !ready || !students.length}
          className="w-full bg-indigo-600 text-white py-4 rounded-2xl font-black flex items-center justify-center gap-2 disabled:opacity-50">
          <Save size={18} /> {saving ? "Save ho raha hai..." : "Save marks"}
        </button>
      </div>
    </div>
  );
}
