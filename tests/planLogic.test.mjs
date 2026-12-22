// Lancer : npm run test:logic   (Node 18+, aucune dépendance)
import test from "node:test";
import assert from "node:assert/strict";
import {
  expectedBreakMinutes, expectedBreakForPlanning, longestContinuousMinutes, periodState, planningStatus, hasPlanning, plannedWorkMinutes, computePlanDay,
  computeBalance, paginateRows, mondayOf, weeksOfMonth, contractMonthMinutes, DEFAULT_PLAN_SETTINGS,
  addDays, isoWeeksOfMonth, modelDateFor, repeatMonthPlans, employeesWithFullMonth, monthRange, addMonths, monthLabel,
} from "../src/lib/planLogic.js";
import { computeDay, countedMinutes, findTimeOrderError, hasInvalidBreakTimes } from "../src/lib/timeLogic.js";
import { staffForRole } from "../src/lib/staff.js";

const S = { ...DEFAULT_PLAN_SETTINGS, lateToleranceMinutes: 5 };
const date = "2026-10-20";
const at = (hhmm, d = date) => { const [h, m] = hhmm.split(":").map(Number); const [Y, M, D] = d.split("-").map(Number); return new Date(Y, M - 1, D, h, m).getTime(); };
const worked = (start, end) => ({ state: "worked", start, end });
const plan = (m, e) => ({ morning: m, evening: e });

test("pause attendue : 5 % avec minimum légal de 20 min dès 6 h", () => {
  assert.equal(expectedBreakMinutes(480, S), 24);          // 8 h -> 24 min (exemple du cahier des charges)
  assert.equal(expectedBreakMinutes(360, S), 20);          // 6 h : 5 % = 18 -> minimum légal 20
  assert.equal(expectedBreakMinutes(300, S), 15);          // 5 h : sous le seuil, 5 % seul
  assert.equal(expectedBreakMinutes(0, S), 0);
  assert.equal(expectedBreakMinutes(480, { ...S, breakMode: "legal" }), 20);
  assert.equal(expectedBreakMinutes(480, { ...S, breakMode: "pct", breakPercent: 10 }), 48);
  assert.equal(expectedBreakMinutes(481, S), 25);          // arrondi à la minute supérieure
});

test("pause longue : 30 min dès 8 h de travail continu, remplace le 3 min/h", () => {
  // 8 h d'affilée -> 30 min (et non 24)
  assert.equal(longestContinuousMinutes(plan(worked("09:00", "17:00"), { state: "off" })), 480);
  assert.equal(expectedBreakForPlanning(plan(worked("09:00", "17:00"), { state: "off" }), S), 30);
  // 8 h en deux blocs séparés par une coupure -> pas continu -> 3 min/h = 24 min
  assert.equal(longestContinuousMinutes(plan(worked("09:00", "13:00"), worked("14:00", "18:00"))), 240);
  assert.equal(expectedBreakForPlanning(plan(worked("09:00", "13:00"), worked("14:00", "18:00")), S), 24);
  // matin et soir accolés (13:00 -> 13:00) = un seul bloc de 8 h -> 30 min
  assert.equal(expectedBreakForPlanning(plan(worked("09:00", "13:00"), worked("13:00", "17:00")), S), 30);
  // au-delà de 8 h : 30 min fixes (11 h -> 30, pas 33)
  assert.equal(expectedBreakForPlanning(plan(worked("08:00", "19:00"), { state: "off" }), S), 30);
  // 7h59 d'affilée -> règle normale : 3 min/h = 24 (arrondi sup.)
  assert.equal(expectedBreakForPlanning(plan(worked("09:00", "16:59"), { state: "off" }), S), 24);
  // minimum légal conservé : 6 h -> 20 min (et non 18)
  assert.equal(expectedBreakForPlanning(plan(worked("09:00", "15:00"), { state: "off" }), S), 20);
  // service de nuit qui passe minuit : 22:00 -> 06:00 = 8 h continues
  assert.equal(expectedBreakForPlanning(plan({ state: "off" }, worked("22:00", "06:00")), S), 30);
  // pause longue désactivée (0) -> retour au 3 min/h
  assert.equal(expectedBreakForPlanning(plan(worked("09:00", "17:00"), { state: "off" }), { ...S, breakLongMinutes: 0 }), 24);
  // sans planning -> 0
  assert.equal(expectedBreakForPlanning(null, S), 0);
  // même calcul dans la ligne du compteur
  const r = computePlanDay({ planning: plan(worked("09:00", "17:00"), { state: "off" }), day: { arrival: at("09:00"), departure: at("17:00") }, declaration: { status: "partial", declaredMinutes: 20 }, emp: {}, settings: S, date });
  assert.deepEqual([r.expectedBreakMinutes, r.deltaBreakMinutes], [30, -10]);
});

test("trois états distincts : non planifié, non travaillé, travaillé", () => {
  assert.equal(periodState(null), "unset");
  assert.equal(periodState(undefined), "unset");
  assert.equal(periodState({ state: "off" }), "off");
  assert.equal(periodState(worked("08:00", "13:00")), "worked");
  assert.equal(periodState(worked("08:00", "")), "unset");
  assert.equal(planningStatus(null), "none");
  assert.equal(planningStatus(plan(null, null)), "none");           // rien saisi != journée non travaillée
  assert.equal(planningStatus(plan({ state: "off" }, null)), "partial");
  assert.equal(planningStatus(plan({ state: "off" }, { state: "off" })), "complete");
  assert.equal(hasPlanning(plan(null, null)), false);
});

test("matin seul, soir seul, deux services, aucun service", () => {
  assert.equal(plannedWorkMinutes(plan(worked("08:00", "13:00"), { state: "off" })), 300);
  assert.equal(plannedWorkMinutes(plan({ state: "off" }, worked("14:00", "19:00"))), 300);
  assert.equal(plannedWorkMinutes(plan(worked("08:00", "13:00"), worked("14:00", "19:00"))), 600);
  assert.equal(plannedWorkMinutes(plan({ state: "off" }, { state: "off" })), 0);
});

test("sans planning : aucun horaire inventé, aucun écart, aucun blocage", () => {
  const r = computePlanDay({ planning: null, day: { arrival: at("09:00"), departure: at("17:00") }, declaration: null, emp: {}, settings: S, date });
  assert.equal(r.hasPlanning, false);
  assert.equal(r.state, "no-planning");
  assert.equal(r.expectedBreakMinutes, 0);
  assert.equal(r.deltaBreakMinutes, 0);
  assert.equal(r.counted, false);
  assert.equal(r.arrivalDeltaMinutes, null);
  assert.equal(r.actualWorkMinutes, 480);                  // heures réelles conservées
});

test("déclaration : prise, partielle, non prise", () => {
  const p = plan(worked("08:00", "13:00"), worked("14:00", "19:00")); // 10 h -> 30 min attendues
  const day = { arrival: at("08:00"), departure: at("19:00") };
  const run = (declaration) => computePlanDay({ planning: p, day, declaration, emp: {}, settings: S, date });
  const taken = run({ status: "taken" });
  assert.deepEqual([taken.expectedBreakMinutes, taken.declaredBreakMinutes, taken.deltaBreakMinutes, taken.counted], [30, 30, 0, true]);
  const partial = run({ status: "partial", declaredMinutes: 10 });
  assert.deepEqual([partial.missingBreakMinutes, partial.extraBreakMinutes, partial.deltaBreakMinutes], [20, 0, -20]);
  const none = run({ status: "none" });
  assert.deepEqual([none.declaredBreakMinutes, none.missingBreakMinutes], [0, 30]);
  const extra = run({ status: "partial", declaredMinutes: 45 });
  assert.deepEqual([extra.missingBreakMinutes, extra.extraBreakMinutes], [0, 15]);
});

test("déclaration à régulariser ou absente : jamais comptée dans le solde", () => {
  const p = plan(worked("08:00", "13:00"), null);
  const day = { arrival: at("08:00"), departure: at("13:00") };
  const pend = computePlanDay({ planning: p, day, declaration: { status: "pending" }, emp: {}, settings: S, date });
  assert.equal(pend.state, "to-regularise"); assert.equal(pend.counted, false);
  const none = computePlanDay({ planning: p, day, declaration: null, emp: {}, settings: S, date });
  assert.equal(none.state, "declaration-missing"); assert.equal(none.counted, false);
  assert.equal(computeBalance([pend, none], S).pendingDays, 2);
});

test("dépassement horaire séparé de la pause (18 h prévu, 19 h réel)", () => {
  const p = plan(null, worked("14:00", "18:00"));
  const day = { arrival: at("14:00"), departure: at("19:00") };
  const r = computePlanDay({ planning: p, day, declaration: { status: "taken" }, emp: {}, settings: S, date });
  assert.equal(r.plannedWorkMinutes, 240);
  assert.equal(r.actualWorkMinutes, 300);
  assert.equal(r.overtimeMinutes, 60);
  assert.equal(r.departureDeltaMinutes, 60);
  assert.equal(r.departureFlag, "over");
  // 5 h de présence : 15 min dues, 12 min prises (pause prévue pour 4 h).
  assert.deepEqual([r.plannedBreakMinutes, r.expectedBreakMinutes, r.declaredBreakMinutes, r.deltaBreakMinutes], [12, 15, 12, -3]);
});

test("arrivée anticipée / tardive avec tolérance", () => {
  const p = plan(worked("08:00", "13:00"), null);
  const f = (a) => computePlanDay({ planning: p, day: { arrival: at(a), departure: at("13:00") }, declaration: { status: "taken" }, emp: {}, settings: S, date });
  assert.equal(f("07:40").arrivalFlag, "early");
  assert.equal(f("08:04").arrivalFlag, "ok");
  assert.equal(f("08:20").arrivalFlag, "late");
});

test("compteur cumulatif : somme des lignes, recalcul sans double comptage", () => {
  const mk = (d, decl) => computePlanDay({ planning: plan(worked("08:00", "12:00"), worked("13:00", "17:00")), day: { arrival: at("08:00", d), departure: at("12:00", d), arrival2: at("13:00", d), departure2: at("17:00", d) }, declaration: decl, emp: {}, settings: S, date: d });
  const rows = [mk("2026-10-19", { status: "none", source: "regularisation" }), mk("2026-10-20", { status: "partial", declaredMinutes: 30, source: "regularisation" }), mk("2026-10-21", { status: "taken", source: "regularisation" })];
  // 8 h en deux services -> 24 min attendues : -24, +6, 0
  const b1 = computeBalance(rows, S);
  assert.deepEqual([b1.missingTotal, b1.extraTotal, b1.netBalance], [24, 6, -18]);
  assert.equal(b1.headline, -24);                           // sans compensation : l'extra ne rattrape pas le manquant
  // recalculer les mêmes jours 10 fois donne le même solde
  let again = rows;
  for (let i = 0; i < 10; i++) again = [mk("2026-10-19", { status: "none", source: "regularisation" }), mk("2026-10-20", { status: "partial", declaredMinutes: 30, source: "regularisation" }), mk("2026-10-21", { status: "taken", source: "regularisation" })];
  assert.deepEqual(computeBalance(again, S), b1);
  const net = computeBalance(rows, { ...S, breakCompensation: "net" });
  assert.equal(net.headline, -18);
  assert.equal(b1.evolution.at(-1).net, -18);
});

test("modification rétroactive : nouvelle référence, mêmes pointages", () => {
  const day = { arrival: at("08:00"), departure: at("16:00") };
  const before = computePlanDay({ planning: plan(worked("08:00", "12:00"), worked("13:00", "17:00")), day, declaration: { status: "partial", declaredMinutes: 20 }, emp: {}, settings: S, date });
  const after = computePlanDay({ planning: plan(worked("08:00", "12:00"), null), day, declaration: { status: "partial", declaredMinutes: 20 }, emp: {}, settings: S, date });
  assert.deepEqual([before.plannedBreakMinutes, after.plannedBreakMinutes], [24, 12]);       // la pause prévue suit le planning
  assert.deepEqual([before.expectedBreakMinutes, after.expectedBreakMinutes], [30, 30]);    // la pause due suit la présence (8 h)
  assert.deepEqual([before.deltaBreakMinutes, after.deltaBreakMinutes], [-10, -10]);
  assert.equal(before.actualWorkMinutes, after.actualWorkMinutes);                          // le réel ne change pas
  assert.equal(computeBalance([after], S).missingTotal, 10);
});

test("service qui passe minuit", () => {
  const p = plan(null, worked("20:00", "02:00"));
  assert.equal(plannedWorkMinutes(p), 360);
});

test("pagination équilibrée de l'impression", () => {
  assert.deepEqual(paginateRows(0, 12), []);
  assert.deepEqual(paginateRows(5, 12), [5]);
  assert.deepEqual(paginateRows(12, 12), [12]);
  assert.deepEqual(paginateRows(13, 12), [7, 6]);          // pas de page quasi vide
  assert.deepEqual(paginateRows(25, 12), [9, 8, 8]);
});

test("semaines et contrat mensuel", () => {
  assert.equal(mondayOf("2026-10-25"), "2026-10-19");       // dimanche -> lundi précédent
  assert.equal(mondayOf("2026-10-19"), "2026-10-19");
  assert.deepEqual(weeksOfMonth(2026, 10), ["2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26"]);
  assert.equal(contractMonthMinutes(35 * 60), Math.round((35 * 60 * 52) / 12));
});

// ---------- Journée coupée (2 blocs, pause non badgée) ----------
import { splitBlocks, expectedBreakBlocks, mergeBlockDeclarations } from "../src/lib/planLogic.js";

test("journée coupée : coupure d'au moins 1 h entre matin et soir", () => {
  assert.ok(splitBlocks(plan(worked("08:00", "13:00"), worked("14:00", "18:00")), S));
  assert.equal(splitBlocks(plan(worked("08:00", "13:00"), worked("13:30", "18:00")), S), null); // 30 min = pas une coupure
  assert.equal(splitBlocks(plan(worked("08:00", "13:00"), { state: "off" }), S), null);
});

test("journée coupée : pause attendue par bloc (3 min/h), somme = pause du jour", () => {
  const p = plan(worked("08:00", "13:00"), worked("14:00", "18:00"));
  assert.deepEqual(expectedBreakBlocks(p, S), [15, 12]);
  assert.equal(expectedBreakForPlanning(p, S), 27);
  // minimum légal 20 min dès 6 h au total : complément sur le bloc le plus long
  const q = plan(worked("08:00", "12:00"), worked("14:00", "16:00"));
  assert.deepEqual(expectedBreakBlocks(q, S), [14, 6]);
  assert.equal(expectedBreakForPlanning(q, S), 20);
  // un bloc de 8 h d'affilée -> 30 min pour ce bloc
  assert.deepEqual(expectedBreakBlocks(plan(worked("06:00", "14:00"), worked("16:00", "18:00")), S), [30, 6]);
});

test("journée coupée : 13h-14h hors Présence et hors Travaillé, pause déclarée déduite du Travaillé", () => {
  const m = computeDay({ arrival: at("08:00"), departure: at("13:00"), arrival2: at("14:00"), departure2: at("18:00"), breakDecl1: 15, breakDecl2: 12 }, {}, {}, date);
  assert.equal(m.spanMinutes, 540);   // Présence 9 h (pas 10 h)
  assert.equal(m.breakMinutes, 27);
  assert.equal(m.workedMinutes, 513); // Travaillé 8 h 33
  assert.equal(m.status, "present");
  // 2e bloc commencé, pas fini : jour incomplet
  const inc = computeDay({ arrival: at("08:00"), departure: at("13:00"), arrival2: at("14:00") }, {}, {}, date);
  assert.equal(inc.status, "incomplete");
  assert.equal(inc.workedMinutes, 0);
});

test("journée coupée : le compteur compare la pause déclarée des deux blocs à 27 min", () => {
  const p = plan(worked("08:00", "13:00"), worked("14:00", "18:00"));
  const day = { arrival: at("08:00"), departure: at("13:00"), arrival2: at("14:00"), departure2: at("18:00"), breakDecl1: 15, breakDecl2: 12 };
  const d1 = { status: "taken", declaredMinutes: 15, expectedMinutesAtDeclaration: 15, block2: { status: "taken", declaredMinutes: 12, expectedMinutesAtDeclaration: 12 } };
  const r = computePlanDay({ planning: p, day, declaration: d1, emp: {}, settings: S, date });
  assert.equal(r.expectedBreakMinutes, 27);
  assert.equal(r.declaredBreakMinutes, 27);
  assert.equal(r.deltaBreakMinutes, 0);
  assert.equal(r.actualWorkMinutes, 540); // heures comptées : présence (pause payée par défaut)
  assert.equal(computePlanDay({ planning: p, day, declaration: d1, emp: {}, settings: { ...S, breakPaid: false }, date }).actualWorkMinutes, 513);
  assert.equal(r.state, "counted");
  // matin pris, après-midi non pris (partiel 5 min) -> 20 déclarées, 7 manquantes
  const d2 = { ...d1, block2: { status: "partial", declaredMinutes: 5, expectedMinutesAtDeclaration: 12 } };
  const r2 = computePlanDay({ planning: p, day, declaration: d2, emp: {}, settings: S, date });
  assert.equal(r2.declaredBreakMinutes, 20);
  assert.equal(r2.missingBreakMinutes, 7);
  // 2e bloc pointé sans déclaration du bloc 2 -> à compléter, pas compté
  const r3 = computePlanDay({ planning: p, day, declaration: { status: "taken", declaredMinutes: 15, expectedMinutesAtDeclaration: 15 }, emp: {}, settings: S, date });
  assert.equal(r3.state, "declaration-missing");
  // un bloc à régulariser -> tout est à régulariser
  assert.equal(mergeBlockDeclarations({ ...d1, status: "pending", declaredMinutes: null }).status, "pending");
});

test("heures comptées : présence pause comprise par défaut (pause payée)", () => {
  // 06:30 -> 12:00 avec 15 min de pause badgée : présence 5h30, travaillé 5h15
  const raw = { arrival: at("06:30"), breakOut: at("09:30"), breakIn: at("09:45"), departure: at("12:00") };
  const m = computeDay(raw, {}, S, date);
  assert.deepEqual([m.spanMinutes, m.breakMinutes, m.workedMinutes], [330, 15, 315]);
  assert.equal(countedMinutes(m, S), 330);                                  // défaut : 5h30 comptées
  assert.equal(countedMinutes(m, { ...S, breakPaid: false }), 315);         // option : 5h15
  assert.equal(countedMinutes({ workedMinutes: 315, breakMinutes: 15 }, S), 330); // ancien document sans spanMinutes
  assert.equal(countedMinutes(null, S), 0);
  // écart au planning : 06:30-12:00 prévu = 5h30, compté 5h30 -> aucun manque
  const pl = plan(worked("06:30", "12:00"), { state: "off" });
  const r = computePlanDay({ planning: pl, day: raw, declaration: { status: "taken" }, emp: {}, settings: S, date });
  assert.deepEqual([r.actualWorkMinutes, r.undertimeMinutes, r.overtimeMinutes], [330, 0, 0]);
  const r2 = computePlanDay({ planning: pl, day: raw, declaration: { status: "taken" }, emp: {}, settings: { ...S, breakPaid: false }, date });
  assert.deepEqual([r2.actualWorkMinutes, r2.undertimeMinutes], [315, 15]);
});

test("journée coupée saisie en Départ pause / Retour pause : la coupure n'est ni présence ni travail", async () => {
  const { coupureAsBlocks } = await import("../src/lib/planLogic.js");
  const { buildMonthlyRecap } = await import("../src/lib/recap.js");
  const p = plan(worked("09:00", "13:00"), worked("14:00", "18:00"));
  const raw = { arrival: at("09:00"), breakOut: at("13:00"), breakIn: at("14:00"), departure: at("18:00") };
  // Avant : 9 h de présence (la coupure 13-14 comptée comme pause payée)
  assert.equal(computeDay(raw, {}, S, date).spanMinutes, 540);
  // Après : planning coupé -> deux blocs, 8 h de présence, 8 h travaillées
  const m = computeDay(coupureAsBlocks(raw, p, S), {}, S, date);
  assert.deepEqual([m.spanMinutes, m.workedMinutes, m.breakMinutes, m.status], [480, 480, 0, "present"]);
  // Planning continu (09-13 + 13-17) : la pause badgée reste une pause, heures inchangées
  assert.equal(coupureAsBlocks(raw, plan(worked("09:00", "13:00"), worked("13:00", "17:00")), S), raw);
  // Sans planning : inchangé
  assert.equal(coupureAsBlocks(raw, null, S), raw);
  // Compteur : 8 h réelles = 8 h prévues, aucune heure sup.
  const r = computePlanDay({ planning: p, day: raw, declaration: { status: "taken" }, emp: {}, settings: S, date });
  assert.deepEqual([r.actualWorkMinutes, r.overtimeMinutes, r.expectedBreakMinutes, r.declaredBreakMinutes], [480, 0, 24, 24]);

  // Récap : ligne pauses prises / attendues
  const day = { date, status: "present", spanMinutes: 480, workedMinutes: 480, breakMinutes: 0 };
  const rec = buildMonthlyRecap({ contractType: "full", weeklyContractMinutes: 2205 }, S, [day], [],
    2026, 10, [{ date, hasPlanning: true, expectedBreakMinutes: 24, declaredBreakMinutes: 20, counted: true, state: "counted" }]);
  assert.deepEqual([rec.totals.workedMinutes, rec.totals.breakTaken, rec.totals.breakExpected, rec.totals.breakPending], [480, 20, 24, 0]);
  const rec2 = buildMonthlyRecap({ contractType: "full", weeklyContractMinutes: 2205 }, S, [day], [],
    2026, 10, [{ date, hasPlanning: true, expectedBreakMinutes: 24, declaredBreakMinutes: null, counted: false, state: "declaration-missing" }]);
  // Rien d'enregistré : la pause est estimée, à part, et jamais comptée comme prise.
  assert.deepEqual([rec2.totals.breakTaken, rec2.totals.breakEstimated, rec2.totals.breakExpected, rec2.totals.breakPending], [0, 24, 24, 0]);
});

test("jour pointé alors que le planning prévoit repos : « hors planning », rien à régulariser", async () => {
  const { ledgerState, isPendingRow } = await import("../src/lib/planLogic.js");
  const { pauseOfDay } = await import("../src/lib/recap.js");
  const d = "2026-11-02";
  const repos = plan({ state: "off" }, { state: "off" });
  const r = computePlanDay({ planning: repos, day: { arrival: at("08:00", d), departure: at("14:04", d) }, declaration: null, emp: {}, settings: S, date: d });
  assert.deepEqual([r.state, r.expectedBreakMinutes, r.counted, r.actualWorkMinutes], ["off-plan", 0, false, 364]);
  // ancienne ligne enregistrée avant la correction : lue comme hors planning
  const old = { hasPlanning: true, plannedWorkMinutes: 0, expectedBreakMinutes: 0, state: "declaration-missing" };
  assert.equal(ledgerState(old), "off-plan");
  assert.equal(isPendingRow(old), false);
  assert.equal(computeBalance([{ ...old, date: d }], S).pendingDays, 0);
  assert.deepEqual(pauseOfDay({ breakMinutes: 0 }, old), { breakTaken: null, breakExpected: null, breakPending: false, offPlan: true });
  // un vrai jour planifié sans déclaration reste à régulariser
  assert.equal(isPendingRow({ hasPlanning: true, plannedWorkMinutes: 360, state: "declaration-missing" }), true);
});

test("journée coupée : pause saisie dans le 2e bloc (08:30-12:30 + 13:34-16:35)", async () => {
  const { blockPauses } = await import("../src/lib/planLogic.js");
  const p = plan(worked("08:30", "12:30"), worked("13:30", "16:30"));
  const base = { arrival: at("08:30"), breakOut: at("10:05"), breakIn: at("10:27"), departure: at("12:30"), arrival2: at("13:34"), departure2: at("16:35") };
  const run = (day, declaration = null) => computePlanDay({ planning: p, day, declaration, emp: {}, settings: S, date });
  // Rien d'enregistré dans le 2e bloc : la pause due (3h01 -> 10 min) est affichée, jamais comptée comme prise.
  const before = computeDay(base, {}, S, date);
  assert.deepEqual([before.spanMinutes, before.breakMinutes, before.workedMinutes], [421, 22, 399]);
  assert.deepEqual(blockPauses(base, p, S), [{ taken: 22, source: "times", expected: 12 }, { taken: null, source: null, expected: 10 }]);
  assert.equal(run(base).state, "declaration-missing");
  // Pause 15:00-15:10 saisie : Présence inchangée, Pause 32 min, Travaillé 6h29, jour compté.
  const day = { ...base, breakOut2: at("15:00"), breakIn2: at("15:10") };
  const m = computeDay(day, {}, S, date);
  assert.deepEqual([m.spanMinutes, m.breakMinutes, m.workedMinutes], [421, 32, 389]);
  const r = run(day);
  assert.deepEqual([r.state, r.declaredBreakMinutes, r.expectedBreakMinutes, r.extraBreakMinutes], ["counted", 32, 22, 10]);
  // Les heures remplacent la déclaration du même bloc : pas de double déduction.
  assert.equal(computeDay({ ...day, breakDecl1: 12, breakDecl2: 9 }, {}, S, date).breakMinutes, 32);
  assert.equal(computeDay({ ...base, breakDecl1: 12, breakDecl2: 9 }, {}, S, date).breakMinutes, 31);
  // Déclaration faite à la tablette pour le 2e bloc seulement : 22 + 9.
  const d2 = { status: "pending", declaredMinutes: null, block2: { status: "taken", declaredMinutes: 9, expectedMinutesAtDeclaration: 9 } };
  assert.equal(run(base, d2).declaredBreakMinutes, 31);
  // Sans planning : attendue calculée sur la durée réelle du bloc. Journée simple : rien à afficher.
  assert.equal(blockPauses(base, null, S)[1].expected, 10);
  assert.equal(blockPauses({ arrival: at("08:30"), departure: at("12:30") }, p, S), null);
});

test("journée coupée : une régularisation couvre toute la journée", () => {
  const p = plan(worked("08:30", "12:30"), worked("13:30", "16:30"));
  const day = { arrival: at("08:30"), departure: at("12:30"), arrival2: at("13:34"), departure2: at("16:35") };
  const reg = { status: "partial", declaredMinutes: 15, expectedMinutesAtDeclaration: 21, source: "regularisation" };
  const run = (d) => computePlanDay({ planning: p, day: d, declaration: reg, emp: {}, settings: S, date });
  assert.deepEqual([run(day).state, run(day).declaredBreakMinutes, run(day).missingBreakMinutes], ["counted", 15, 7]);
  // Heures d'un seul bloc : la régularisation reste ; heures des deux blocs : elles la remplacent.
  const b1 = { ...day, breakOut: at("10:05"), breakIn: at("10:27") };
  assert.equal(run(b1).declaredBreakMinutes, 15);
  assert.equal(run({ ...b1, breakOut2: at("15:00"), breakIn2: at("15:10") }).declaredBreakMinutes, 32);
});

test("dupliquer un mois : même jour de la semaine, semaine de même rang, toujours dans le mois modèle", () => {
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  assert.equal(monthRange("2028-02").to, "2028-02-29"); // année bissextile
  assert.equal(monthLabel("2026-12"), "décembre 2026");
  assert.deepEqual(isoWeeksOfMonth("2027-02"), ["2027-02-01", "2027-02-08", "2027-02-15", "2027-02-22"]);
  assert.deepEqual(isoWeeksOfMonth("2026-12"), ["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
  // Février (4 semaines) -> mars : 2e mardi -> 2e mardi. Avril (5 semaines) : la 5e reprend la 1re.
  assert.equal(modelDateFor("2027-03-09", "2027-02"), "2027-02-09");
  assert.equal(modelDateFor("2027-04-27", "2027-02"), "2027-02-02");
  // Décembre 2026 -> vendredi 1er janvier 2027 : semaine 5 du modèle, son vendredi est hors du mois, donc vendredi 25.
  assert.equal(modelDateFor("2027-01-01", "2026-12"), "2026-12-25");
  const dow = (d) => new Date(d + "T12:00:00").getDay();
  for (const model of ["2026-12", "2027-01", "2027-02", "2027-04", "2028-02"]) {
    const { from, to } = monthRange(model);
    // Sur 3 ans : même jour de la semaine, et le modèle ne sort jamais de son mois.
    for (let d = "2027-01-01"; d <= "2029-12-31"; d = addDays(d, 1)) {
      const s = modelDateFor(d, model);
      assert.equal(dow(s), dow(d)); assert.ok(s >= from && s <= to, `${d} -> ${s}`);
    }
    // Dans le mois modèle lui-même, une semaine de ce mois se recopie à l'identique.
    for (const w of isoWeeksOfMonth(model)) for (let i = 0; i < 7; i++) { const d = addDays(w, i); if (d >= from && d <= to) assert.equal(modelDateFor(d, model), d); }
  }

  // Semaines alternées A / B en février -> mars : A, B, A, B dans le même ordre, jamais mélangées dans une semaine.
  const src = [];
  for (let i = 0; i < 28; i++) { const d = addDays("2027-02-01", i); if (dow(d) !== 0) src.push({ employeeId: "a", date: d, morning: Math.floor(i / 7) % 2 ? worked("14:00", "19:00") : worked("08:00", "13:00"), evening: { state: "off" } }); }
  src.push({ employeeId: "z", date: "2027-02-01", morning: worked("08:00", "13:00"), evening: null }); // salarié non demandé
  const out = repeatMonthPlans(src, [{ id: "a", siteId: "s1" }], "2027-02", "2027-03-01", "2027-03-31");
  assert.equal(out.length, 27); // 31 jours moins 4 dimanches « à planifier » (non copiés)
  const start = Object.fromEntries(out.map((p) => [p.date, p.morning.start]));
  assert.deepEqual(["2027-03-01", "2027-03-06", "2027-03-08", "2027-03-15", "2027-03-22"].map((d) => start[d]), ["08:00", "08:00", "14:00", "08:00", "14:00"]);
  assert.deepEqual(out[0], { siteId: "s1", employeeId: "a", date: "2027-03-01", morning: worked("08:00", "13:00"), evening: { state: "off" } });

  // Mois rempli = chaque semaine a au moins un jour décidé.
  assert.deepEqual(employeesWithFullMonth(src, "2027-02"), ["a"]);
  assert.deepEqual(employeesWithFullMonth(src.filter((p) => p.date < "2027-02-22"), "2027-02"), []);
});

test("fiche « Directeur » : visible par l'admin seulement, la fiche nominative reste visible par tous", () => {
  const emps = [
    { id: "a", firstName: "Directeur", displayName: "Directeur Luce Passy" },
    { id: "b", firstName: " DIRECTEUR ", displayName: "Directeur Baradis" },
    { id: "c", firstName: "Nizar", displayName: "BALI Nizar", category: "cadre" },
    { id: "d", displayName: "Sans prénom" },
  ];
  const ids = (role) => staffForRole(emps, role).map((e) => e.id).join("");
  assert.equal(ids("admin"), "abcd");
  assert.equal(ids("director"), "cd");
  assert.equal(ids("supervisor"), "cd");
});

test("journée normale : les heures de pause réelles comptent comme pause prise, avec ou sans déclaration", async () => {
  const { pauseOfDay } = await import("../src/lib/recap.js");
  const p = plan(worked("05:45", "12:00"), { state: "off" }); // 6h15 prévues -> 20 min attendues
  const day = { arrival: at("06:25"), breakOut: at("10:12"), breakIn: at("10:29"), departure: at("12:02") };
  const run = (declaration, d = day) => computePlanDay({ planning: p, day: d, declaration, emp: {}, settings: S, date });
  // Planning ajouté après coup, aucune déclaration : 17 min prises sur 20, rien à régulariser.
  const r = run(null);
  assert.deepEqual([r.state, r.expectedBreakMinutes, r.declaredBreakMinutes, r.missingBreakMinutes], ["counted", 17, 17, 0]); // présence 5h37 -> 17 min dues
  assert.equal(r.actualWorkMinutes, 337); // présence inchangée
  assert.deepEqual(pauseOfDay({ breakMinutes: 17 }, r), { breakTaken: 17, breakExpected: 17, breakPending: false, offPlan: false });
  // Le réel prime sur la déclaration, quelle qu'elle soit.
  for (const d of [{ status: "taken" }, { status: "pending" }, { status: "none", source: "regularisation" }]) assert.equal(run(d).declaredBreakMinutes, 17);
  // Double appui (0 min) ou retour manquant : pas une pause, on garde la déclaration.
  for (const breakIn of [day.breakOut, null]) {
    assert.equal(run(null, { ...day, breakIn }).state, "declaration-missing");
    assert.equal(run({ status: "taken" }, { ...day, breakIn }).declaredBreakMinutes, 20);
  }
});

test("pauses estimées : variables, total égal à l'attendu, jamais mélangées aux pauses réelles", async () => {
  const { buildMonthlyRecap } = await import("../src/lib/recap.js");
  const emp = { contractType: "full", weeklyContractMinutes: 2205 };
  const dates = (n) => Array.from({ length: n }, (_, i) => `2026-10-${String(i + 1).padStart(2, "0")}`);
  const recap = (list, leaves = []) => {
    const days = [], ledger = [];
    for (const { d, start = "08:00", end = "17:00", brk = null, declaration = null, open = false } of list) {
      const raw = { arrival: at(start, d), departure: open ? null : at(end, d), breakOut: brk ? at(brk[0], d) : null, breakIn: brk ? at(brk[1], d) : null };
      const off = { state: "off" };
      days.push({ date: d, status: "present", ...raw, ...computeDay(raw, {}, S, d) });
      ledger.push(computePlanDay({ planning: plan(worked(start, end), off), day: raw, declaration, emp, settings: S, date: d }));
    }
    const r = buildMonthlyRecap(emp, S, days, leaves, 2026, 10, ledger);
    return { totals: r.totals, row: Object.fromEntries(r.weeks.flatMap((w) => w.rows).map((x) => [x.date, x])) };
  };
  const est = (r, ds) => ds.map((d) => r.row[d].breakEstimated);

  // 9 h par jour, 30 min attendues : +2, −2, +3, −4… et total exact quel que soit le nombre de jours.
  for (let n = 1; n <= 31; n++) {
    const r = recap(dates(n).map((d) => ({ d })));
    assert.equal(r.totals.breakEstimated, 30 * n);
    assert.equal(r.totals.breakTaken, 0);
    assert.equal(r.totals.breakPending, 0);
    est(r, dates(n)).forEach((m) => assert.ok(m >= 25 && m <= 35));
  }
  assert.deepEqual(est(recap(dates(8).map((d) => ({ d }))), dates(8)), [32, 28, 33, 26, 35, 27, 34, 25]);

  // Pause réelle, déclarée, refusée, ou journée en cours : jamais remplacée par une estimation.
  const [a, b, c, d, e] = dates(5);
  const mixed = recap([{ d: a, brk: ["12:00", "12:17"] }, { d: b, declaration: { status: "none" } }, { d: c }, { d }, { d: e, open: true }]);
  assert.deepEqual(est(mixed, [a, b, e]), [null, null, null]);
  assert.deepEqual([mixed.row[a].breakTaken, mixed.row[b].breakTaken, mixed.row[c].breakTaken], [17, 0, null]);
  assert.deepEqual([mixed.totals.breakTaken, mixed.totals.breakEstimated], [17, 60]);

  // Départ validé « Pause différente ou impossible à déclarer » : à régulariser, jamais estimé. Jour de congé : non plus.
  const pending = recap([{ d: a, declaration: { status: "pending" } }, { d: b }], [{ startDate: b, endDate: b, type: "cp" }]);
  assert.deepEqual(est(pending, [a, b]), [null, null]);
  assert.equal(pending.row[a].breakPending, true);

  // Journées de 6 h (20 min attendues) : jamais sous le minimum légal ni 3 durées identiques, donc quelques minutes en plus.
  const legal = est(recap(dates(22).map((x) => ({ d: x, end: "14:00" }))), dates(22));
  assert.ok(legal.every((m) => m >= 20 && m <= 21));
  assert.ok(legal.reduce((x, y) => x + y, 0) - 22 * 20 <= 11);
  // Mois mélangés : 5 min d'écart au plus, jamais 3 durées identiques à la suite, total exact dès que des journées le permettent.
  const ends = ["12:00", "14:00", "17:00", "13:00", "14:00", "14:00", "17:00"], wait = { "12:00": 12, "13:00": 15, "14:00": 20, "17:00": 30 };
  for (let shift = 0; shift < 7; shift++) for (let n = 7; n <= 31; n++) {
    const end = dates(n).map((_, i) => ends[(i * (shift + 1) + shift) % 7]);
    if (!end.some((e) => e !== "14:00")) continue;
    const v = est(recap(dates(n).map((d, i) => ({ d, end: end[i] }))), dates(n));
    v.forEach((m, i) => {
      assert.ok(Math.abs(m - wait[end[i]]) <= 5);
      assert.ok(!(i > 1 && m === v[i - 1] && m === v[i - 2]), v.join(" "));
    });
    assert.equal(v.reduce((x, y) => x + y, 0), end.reduce((x, e) => x + wait[e], 0));
  }
  // Matinées courtes (12 min attendues) : les écarts restent possibles, total exact.
  const short = est(recap(dates(5).map((x) => ({ d: x, end: "12:00" }))), dates(5));
  assert.equal(short.reduce((x, y) => x + y, 0), 60);
  assert.ok(new Set(short).size > 1);
});

test("pauses estimées : journée coupée avec une pause réelle sur un seul bloc, non estimée", async () => {
  const { estimateMissingBreaks } = await import("../src/lib/recap.js");
  const p = plan(worked("09:00", "13:00"), worked("14:00", "18:00"));
  const raw = { arrival: at("09:00"), departure: at("13:00"), arrival2: at("14:00"), departure2: at("18:00") };
  const run = (day) => estimateMissingBreaks([{ day: { date, ...day, ...computeDay(day, {}, S, date) }, ledger: computePlanDay({ planning: p, day, declaration: null, emp: {}, settings: S, date }) }], S);
  assert.deepEqual(run(raw), { [date]: 24 });
  assert.deepEqual(run({ ...raw, breakOut: at("10:00"), breakIn: at("10:10") }), {});
});

test("heures de pause incohérentes : jamais 23h45, jour à régulariser et non estimé", async () => {
  const { pauseOfDay, estimateMissingBreaks } = await import("../src/lib/recap.js");
  const day = (a, o, i, d) => ({ date, arrival: at(a), breakOut: at(o), breakIn: at(i), departure: at(d) });
  const p = plan(worked("08:45", "13:00"), { state: "off" });
  // Retour avant départ (cas réel), retour après le départ, pause avant l'arrivée.
  for (const d of [day("08:00", "10:30", "10:15", "13:00"), day("07:00", "11:00", "18:18", "13:30"), day("14:04", "10:50", "11:12", "21:28")]) {
    const m = computeDay(d, {}, S, date);
    assert.equal(m.breakMinutes, 0);
    assert.ok(m.spanMinutes > 0 && hasInvalidBreakTimes(d));
    const row = computePlanDay({ planning: p, day: d, declaration: null, emp: {}, settings: S, date });
    assert.equal(row.state, "declaration-missing");
    assert.equal(pauseOfDay({ ...d, ...m }, row).breakPending, true);
    assert.deepEqual(estimateMissingBreaks([{ day: { ...d, ...m }, ledger: row }], S), {});
  }
  // Heures inversées avec un planning coupé : pas lues comme deux blocs.
  const inverted = day("09:00", "14:00", "13:00", "18:00");
  const split = computePlanDay({ planning: plan(worked("09:00", "13:00"), worked("14:00", "18:00")), day: inverted, declaration: null, emp: {}, settings: S, date });
  assert.deepEqual([split.actualWorkMinutes, split.state], [540, "declaration-missing"]);
  // 2e bloc : même règle, la pause du 1er bloc reste comptée.
  const two = { ...day("08:00", "10:00", "10:12", "12:00"), arrival2: at("14:00"), breakOut2: at("16:30"), breakIn2: at("16:20"), departure2: at("18:00") };
  assert.equal(computeDay(two, {}, S, date).breakMinutes, 12);
  assert.equal(hasInvalidBreakTimes(two), true);
  // Vraie vacation de nuit : la pause à cheval sur minuit reste comptée.
  const night = day("20:00", "23:45", "00:15", "04:00");
  assert.deepEqual([computeDay(night, {}, S, date).breakMinutes, hasInvalidBreakTimes(night)], [30, false]);
  assert.equal(computeDay(day("20:00", "00:30", "00:50", "04:00"), {}, S, date).breakMinutes, 20);
});

test("Corriger : heures dans le désordre refusées, dans les deux blocs", () => {
  const err = (o) => findTimeOrderError(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, at(v)])));
  const ok = { arrival: "08:00", breakOut: "10:15", breakIn: "10:30", departure: "13:00" };
  assert.equal(err(ok), null);
  assert.equal(err({ arrival: "08:00" }), null);
  assert.equal(err({ arrival: "20:00", breakOut: "23:45", breakIn: "00:15", departure: "04:00" }), null);
  assert.deepEqual(err({ ...ok, breakOut: "10:30", breakIn: "10:15" }), { key: "breakIn", before: "breakOut" });
  assert.deepEqual(err({ ...ok, breakIn: "18:18" }), { key: "departure", before: "breakIn" });
  assert.deepEqual(err({ ...ok, breakOut: "07:00" }), { key: "breakOut", before: "arrival" });
  const second = { arrival2: "14:00", breakOut2: "16:00", breakIn2: "16:10", departure2: "18:00" };
  assert.equal(err({ ...ok, ...second }), null);
  assert.deepEqual(err({ ...ok, ...second, breakIn2: "15:50" }), { key: "breakIn2", before: "breakOut2" });
  assert.deepEqual(err({ ...ok, ...second, arrival2: "12:30" }), { key: "arrival2", before: "departure" });
});

test("pause due : calculée sur la présence réelle, pause prise non pointée sur le planning", async () => {
  const { dueBreakBlocks } = await import("../src/lib/planLogic.js");
  const { estimateMissingBreaks } = await import("../src/lib/recap.js");
  const off = { state: "off" };
  const run = (p, day, declaration = { status: "taken" }) => {
    const r = computePlanDay({ planning: p, day, declaration, emp: {}, settings: S, date });
    return [r.plannedBreakMinutes, r.declaredBreakMinutes, r.expectedBreakMinutes, r.deltaBreakMinutes];
  };
  const eight = plan(worked("10:00", "18:00"), off), seven = plan(worked("10:00", "17:00"), off);
  // Départ avancé (prévu 8 h, parti après 7 h) puis retardé (prévu 7 h, resté 8 h).
  assert.deepEqual(run(eight, { arrival: at("10:00"), departure: at("17:00") }), [30, 30, 21, 9]);
  assert.deepEqual(run(seven, { arrival: at("10:00"), departure: at("18:00") }), [21, 21, 30, -9]);
  // Pause pointée : c'est elle qui compte ; elle fait partie de la présence et ne coupe pas les 8 h.
  assert.deepEqual(run(eight, { arrival: at("10:00"), breakOut: at("13:00"), breakIn: at("13:21"), departure: at("17:00") }), [30, 21, 21, 0]);
  assert.deepEqual(run(seven, { arrival: at("10:00"), breakOut: at("13:00"), breakIn: at("13:30"), departure: at("18:00") }), [21, 30, 30, 0]);
  // Règle sur la présence : 5h45, 6 h, 5h30, 7 h, 5 h, 7h59, 8 h.
  assert.deepEqual([345, 360, 330, 420, 300, 479, 480].map((m) => dueBreakBlocks({ arrival: 0, departure: m * 60000 }, S)[0]), [18, 20, 17, 21, 15, 24, 30]);
  // Journée coupée : bloc par bloc, complément légal dès 6 h au total ; vacation passant minuit.
  const split = (d2) => ({ arrival: at("09:00"), departure: at("13:00"), arrival2: at("14:00"), departure2: d2 && at(d2) });
  assert.deepEqual(dueBreakBlocks(split("18:00"), S), [12, 12]);
  assert.deepEqual(dueBreakBlocks(split("16:00"), S), [14, 6]);
  assert.deepEqual(dueBreakBlocks({ arrival: at("20:00"), departure: at("04:00") }, S), [30]);
  // Départ pas encore pointé : présence inconnue, la pause prévue reste affichée et rien n'est compté.
  assert.equal(dueBreakBlocks(split(null), S), null);
  const open = computePlanDay({ planning: eight, day: { arrival: at("10:00") }, declaration: null, emp: {}, settings: S, date });
  assert.deepEqual([open.state, open.expectedBreakMinutes, open.counted], ["in-progress", 30, false]);
  // Rien de pointé ni déclaré : estimation autour de la pause prévue, même si la due est plus basse.
  const day = { date, arrival: at("10:00"), departure: at("17:00") };
  const est = (declaration) => estimateMissingBreaks([{ day: { ...day, ...computeDay(day, {}, S, date) }, ledger: computePlanDay({ planning: eight, day, declaration, emp: {}, settings: S, date }) }], S);
  assert.deepEqual(est(null), { [date]: 30 });
  assert.deepEqual(est({ status: "pending" }), {});
});
