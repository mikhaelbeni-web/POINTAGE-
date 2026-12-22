// ============================================================
// recapData.js — Lecture des données d'un mois et construction du récap d'un salarié.
// Partagé par le Récap et la fenêtre Corriger : mêmes données, donc mêmes pauses estimées.
// ============================================================
import { getDaysRangeHealed, getLeaves } from "./store";
import { getLedgerRows } from "./planStore";
import { buildMonthlyRecap, monthBounds } from "./recap";

/** Retourne { weeks, totals, cadre?, stale } ; stale = nombre de jours non recalculés. */
export async function loadMonthlyRecap(emp, settings, year, month) {
  const { start, end } = monthBounds(year, month);
  // Recalcule d'abord les jours restés en suspens (coupure réseau…).
  const { days, stale } = await getDaysRangeHealed(emp, start, end);
  const leaves = await getLeaves(emp.id, start, end);
  let ledger = [];
  try { ledger = (await getLedgerRows(emp.id)).filter((l) => l.date >= start && l.date <= end); } catch (_) { /* pauses indisponibles : heures quand même */ }
  return { ...buildMonthlyRecap(emp, settings, days, leaves, year, month, ledger), stale };
}
