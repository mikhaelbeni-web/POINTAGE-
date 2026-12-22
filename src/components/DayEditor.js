"use client";
import { useEffect, useState } from "react";
import { Modal, Field, inp, btnPrimary, btnGhost } from "./Employees";
import { setDayTimes, addLeave, getLeaves, deleteLeave, getDaysRange, setCadreHalfDay, getSettings } from "../lib/store";
import { leaveLabel, LEAVE_TYPES } from "./ui";
import { minutesToHHhMM, timeOnDate, computeDay, findTimeOrderError } from "../lib/timeLogic";
import { realApi, recomputePlanDay } from "../lib/planStore";
import { coupureAsBlocks, blockPauses } from "../lib/planLogic";
import { loadMonthlyRecap } from "../lib/recapData";

const TIME_KEYS = ["arrival", "breakOut", "breakIn", "departure", "arrival2", "breakOut2", "breakIn2", "departure2"];
const TIME_LABELS = {
  arrival: "Arrivée", breakOut: "Départ pause", breakIn: "Retour pause", departure: "Départ",
  arrival2: "2e arrivée", breakOut2: "2e départ pause", breakIn2: "2e retour pause", departure2: "2e départ",
};
const EMPTY_TIMES = Object.fromEntries(TIME_KEYS.map((k) => [k, ""]));

// Aperçu en direct, avec les mêmes calculs que l'enregistrement (timeLogic / planLogic).
// decl = pauses déclarées à la tablette { breakDecl1, breakDecl2 }, utilisées pour un bloc sans heures de pause.
function previewDay({ times, decl, planning, settings, date }) {
  const typed = Object.fromEntries(TIME_KEYS.map((k) => [k, timeOnDate(date, times[k])]));
  const day = coupureAsBlocks({ ...typed, ...decl }, planning, settings);
  const m = computeDay(day, {}, settings, date);
  const hasSpan = !!((day.arrival && day.departure) || (day.arrival2 && day.departure2));
  return {
    orderError: findTimeOrderError(typed),
    coupure: day.arrival2 != null && typed.arrival2 == null,
    span: hasSpan ? m.spanMinutes : null,
    brk: m.breakMinutes,
    worked: hasSpan ? Math.max(0, m.spanMinutes - m.breakMinutes) : null,
    blocks: blockPauses(day, planning, settings),
  };
}

function LivePreview({ times, preview }) {
  const { orderError, coupure, span, brk, worked } = preview;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 20px", padding: "10px 14px", background: "var(--ink-2)", borderRadius: 9, fontSize: 14 }}>
      <span style={{ color: "var(--text-dim)" }}>Présence (pause comprise) : <strong style={{ color: "var(--text)" }}>{span != null ? minutesToHHhMM(span) : "—"}</strong></span>
      <span style={{ color: "var(--text-dim)" }}>Pause : <strong style={{ color: "var(--amber)" }}>{orderError ? "—" : minutesToHHhMM(brk)}</strong></span>
      <span style={{ color: "var(--text-dim)" }}>Heures travaillées : <strong style={{ color: "var(--green)" }}>{worked != null && !orderError ? minutesToHHhMM(worked) : "—"}</strong></span>
      {coupure && <span style={{ color: "var(--text-faint)", fontSize: 12 }}>Journée coupée au planning : {times.breakOut}–{times.breakIn} = coupure, non comptée</span>}
    </div>
  );
}

// Pause d'un bloc de la journée coupée : prise (heures), déclarée à la tablette, ou seulement attendue.
function BlockPause({ label, block }) {
  if (!block) return null;
  const { taken, source, expected } = block;
  const exp = expected != null ? `pause attendue : ${expected} min` : null;
  const text = source === "times" ? `pause prise : ${taken} min`
    : source === "declared" ? `pause déclarée à la tablette : ${taken} min`
    : "aucune pause enregistrée";
  return (
    <div style={{ gridColumn: "1 / -1", fontSize: 13, color: source ? "var(--text-dim)" : "var(--amber)" }}>
      {label} · {[text, exp].filter(Boolean).join(" · ")}
    </div>
  );
}

function tsToHHMM(ts) {
  if (!ts) return "";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export default function DayEditor({ emp, date, managerId, onClose }) {
  const [times, setTimes] = useState(EMPTY_TIMES);
  const [decl, setDecl] = useState({ breakDecl1: null, breakDecl2: null });
  const [leaves, setLeaves] = useState([]);
  const [leaveForm, setLeaveForm] = useState({ type: "cp", startDate: date, endDate: date, note: "" });
  const [saving, setSaving] = useState(false);
  const [plan, setPlan] = useState({ planning: null, settings: {} });
  const [recapRow, setRecapRow] = useState(null); // ligne de ce jour dans le Récap (pause estimée)

  useEffect(() => {
    (async () => {
      const ds = await getDaysRange(emp.id, date, date);
      if (ds[0]) {
        setTimes(Object.fromEntries(TIME_KEYS.map((k) => [k, tsToHHMM(ds[0][k])])));
        setDecl({ breakDecl1: ds[0].breakDecl1 ?? null, breakDecl2: ds[0].breakDecl2 ?? null });
      }
      setLeaves(await getLeaves(emp.id, date, date));
    })();
    Promise.all([realApi.getPlannings(date, date), getSettings()])
      .then(([ps, st]) => setPlan({ planning: ps.find((p) => p.employeeId === emp.id) || null, settings: st || {} }))
      .catch(() => setPlan({ planning: null, settings: {} }));
  }, [emp.id, date]);

  useEffect(() => {
    let current = true;
    setRecapRow(null);
    if (emp.category === "cadre") return undefined;
    const [year, month] = date.split("-").map(Number);
    getSettings()
      .then((st) => loadMonthlyRecap(emp, st, year, month))
      .then(({ weeks }) => { if (current) setRecapRow(weeks.flatMap((w) => w.rows).find((r) => r.date === date) || null); })
      .catch(() => { /* information facultative : la correction reste possible */ });
    return () => { current = false; };
  }, [emp.id, date]); // eslint-disable-line

  const preview = previewDay({ times, decl, ...plan, date });
  const { orderError } = preview;
  const timeField = (key, label) => (
    <Field label={label}><input type="time" style={inp} value={times[key]} onChange={(e) => setTimes({ ...times, [key]: e.target.value })} /></Field>
  );

  async function save() {
    if (orderError) return;
    setSaving(true);
    await setDayTimes(emp.id, date, Object.fromEntries(TIME_KEYS.map((k) => [k, times[k] || null])), managerId);
    // Compteur de pauses du jour : mis à jour tout de suite pour le Récap, l'impression et la vue Semaine.
    try { await recomputePlanDay(emp.id, date, { reason: "correction des horaires", by: managerId }); }
    catch (_) { /* repris à l'ouverture du tableau de bord (recomputeStale) */ }
    setSaving(false);
    onClose();
  }

  async function addLeaveEntry() {
    await addLeave(emp.id, leaveForm.type, leaveForm.startDate, leaveForm.endDate, leaveForm.note);
    setLeaves(await getLeaves(emp.id, date, date));
  }

  return (
    <Modal title={`${emp.displayName} — ${new Date(date).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}`} onClose={onClose}>
      <div style={{ display: "grid", gap: 14 }}>
        {emp.category === "cadre" ? (
          <CadreEdit emp={emp} date={date} managerId={managerId} />
        ) : (
          <>
            <p style={{ fontSize: 13, color: "var(--text-dim)" }}>
              Correction manuelle des horaires. Laisser vide = non pointé. Recalcul automatique après enregistrement.
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              {timeField("arrival", "Arrivée")}
              {timeField("breakOut", "Départ pause")}
              {timeField("breakIn", "Retour pause")}
              {timeField("departure", "Départ")}
              <BlockPause label="1er bloc" block={preview.blocks?.[0]} />
              {timeField("arrival2", "2e arrivée (journée coupée)")}
              {timeField("breakOut2", "2e départ pause")}
              {timeField("breakIn2", "2e retour pause")}
              {timeField("departure2", "2e départ (journée coupée)")}
              <BlockPause label="2e bloc" block={preview.blocks?.[1]} />
            </div>
            <LivePreview times={times} preview={preview} />
            {orderError && (
              <div role="alert" style={{ fontSize: 13, color: "var(--red)" }}>
                {TIME_LABELS[orderError.key]} ({times[orderError.key]}) est avant {TIME_LABELS[orderError.before]} ({times[orderError.before]}). Corriger ces heures pour pouvoir enregistrer.
              </div>
            )}
            {recapRow?.breakEstimated != null && !preview.brk && (
              <div style={{ fontSize: 13, color: "var(--amber)" }}>
                Pause estimée, non pointée : {recapRow.breakEstimated} min dans le Récap (attendue : {recapRow.breakExpected} min). Saisir les heures de pause réelles la remplace.
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
              <button onClick={save} disabled={saving || !!orderError} style={{ ...btnPrimary, opacity: orderError ? 0.5 : 1 }}>{saving ? "…" : "Enregistrer les horaires"}</button>
            </div>
          </>
        )}

        <hr style={{ border: "none", borderTop: "1px solid var(--line)", margin: "4px 0" }} />

        <h4 style={{ fontSize: 15, fontWeight: 600 }}>Congés / absences</h4>
        {leaves.length > 0 && (
          <div style={{ display: "grid", gap: 6 }}>
            {leaves.map((l) => (
              <div key={l.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 12px", background: "var(--ink-2)", borderRadius: 9, fontSize: 14 }}>
                <span>{leaveLabel(l.type)} · {l.startDate} → {l.endDate}</span>
                <button onClick={async () => { await deleteLeave(l.id); setLeaves(await getLeaves(emp.id, date, date)); }} style={{ color: "var(--red)", fontSize: 13 }}>Suppr.</button>
              </div>
            ))}
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
          <Field label="Type">
            <select style={inp} value={leaveForm.type} onChange={(e) => setLeaveForm({ ...leaveForm, type: e.target.value })}>
              {LEAVE_TYPES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Field>
          <Field label="Du"><input type="date" style={inp} value={leaveForm.startDate} onChange={(e) => setLeaveForm({ ...leaveForm, startDate: e.target.value })} /></Field>
          <Field label="Au"><input type="date" style={inp} value={leaveForm.endDate} onChange={(e) => setLeaveForm({ ...leaveForm, endDate: e.target.value })} /></Field>
        </div>
        <button onClick={addLeaveEntry} style={btnGhost}>+ Ajouter le congé</button>
      </div>
    </Modal>
  );
}

function CadreEdit({ emp, date, managerId }) {
  const [day, setDay] = useState(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getDaysRange(emp.id, date, date).then((ds) => setDay(ds[0] || { morning: null, afternoon: null }));
  }, [emp.id, date]);

  async function set(half, value) {
    await setCadreHalfDay(emp.id, date, half, value, "manual", managerId);
    const ds = await getDaysRange(emp.id, date, date);
    setDay(ds[0] || {});
    setSaved(true); setTimeout(() => setSaved(false), 1500);
  }

  if (!day) return <p style={{ color: "var(--text-dim)" }}>Chargement…</p>;

  const Row = ({ half, label }) => (
    <div>
      <div style={{ fontSize: 13, color: "var(--text-dim)", marginBottom: 6 }}>{label}</div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button onClick={() => set(half, "present")} style={chip(day[half] === "present", "var(--green)")}>Présent</button>
        {LEAVE_TYPES.map(([k, lab]) => (
          <button key={k} onClick={() => set(half, k)} style={chip(day[half] === k, "var(--blue)")}>{lab}</button>
        ))}
      </div>
    </div>
  );

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <p style={{ fontSize: 13, color: "var(--text-dim)" }}>Cadre — déclaration par demi-journée. Enregistrement immédiat.</p>
      <Row half="morning" label="Matin" />
      <Row half="afternoon" label="Après-midi" />
      {saved && <p style={{ color: "var(--green)", fontSize: 13 }}>✓ Enregistré</p>}
    </div>
  );
}

function chip(active, color) {
  return {
    padding: "8px 12px", borderRadius: 8, fontSize: 13, fontWeight: 500,
    background: active ? `color-mix(in srgb, ${color} 22%, var(--ink-2))` : "var(--ink-2)",
    border: `1px solid ${active ? color : "var(--line)"}`, color: "var(--text)",
  };
}
