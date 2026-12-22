// 7 GRAMS notifications: runs on GitHub Actions (see .github/workflows/notify.yml)
import admin from "firebase-admin";

const OWNER = "osopp2016@gmail.com";
const APP = "https://mohammed007700.github.io/7grams/";
if (!process.env.FIREBASE_SA) { console.log("FIREBASE_SA secret is not set yet; nothing to do."); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SA)) });
const db = admin.firestore(), fcm = admin.messaging();

/* GitHub often starts scheduled runs late, so the reminder is not tied to one exact run:
   the first run after 6:00 (or 18:00) Riyadh time, up to 3 hours late, sends it once and records it in jobs/remind */
const riyadh = new Date(Date.now() + 3 * 3600e3);
const rh = riyadh.getUTCHours(), rday = riyadh.toISOString().slice(0, 10);
const slot = rh >= 6 && rh < 9 ? "remind-m" : rh >= 18 && rh < 21 ? "remind-n" : "";
let mode = process.env.MODE || "events";
if (mode === "events" && slot) {
  const ref = db.doc("jobs/remind"), key = rday + "_" + slot;
  const last = ((await ref.get()).data() || {}).last;
  if (last !== key) { await ref.set({ last: key, at: Date.now() }); mode = slot; }
}
const pick = (v, lang) => Array.isArray(v) ? (lang === "en" ? v[0] : v[1]) || v[0] || "" : String(v || "");

const members = {}; (await db.collection("members").get()).docs.forEach(d => { members[d.id] = d.data(); });
const isAdminEmail = e => e === OWNER || (members[e] && members[e].role === "admin");
const tokens = (await db.collection("push").get()).docs.map(d => ({ id: d.id, ...d.data() })).filter(t => t.token);

async function send(t, title, body) {
  try {
    await fcm.send({ token: t.token, webpush: { headers: { Urgency: "high" }, notification: { title, body, icon: APP + "icon-192.png" }, fcmOptions: { link: APP } } });
    return true;
  } catch (e) {
    const c = (e && e.code) || "";
    if (/not-registered|invalid-registration|invalid-argument/.test(c)) await db.doc("push/" + t.id).delete().catch(() => {});
    console.log("send failed", t.email, c); return false;
  }
}

if (mode === "events") {
  const snap = await db.collection("notify").where("sent", "==", false).limit(300).get();
  const evs = snap.docs.map(d => ({ ref: d.ref, ...d.data() })).sort((a, b) => (a.at || 0) - (b.at || 0));
  if (evs.length) {
    const admins = tokens.filter(t => isAdminEmail(String(t.email || "").toLowerCase()));
    for (const t of admins) {
      const L = t.lang === "en" ? "en" : "ar";
      if (evs.length <= 6) {
        for (const n of evs) await send(t, `${pick(n.title, L)} · ${n.branch || ""}`, `${n.name || n.email}: ${pick(n.body, L)}`);
      } else {
        const lines = evs.slice(-5).map(n => `${n.branch || ""} · ${n.name || n.email}: ${pick(n.title, L)}`).join("\n");
        await send(t, L === "en" ? `${evs.length} new staff updates` : `${evs.length} تحديث جديد من الموظفين`, lines);
      }
    }
    const b = db.batch(); evs.forEach(n => b.update(n.ref, { sent: true })); await b.commit();
  }
  // keep the collection small: drop sent events older than 14 days
  const old = await db.collection("notify").where("at", "<", Date.now() - 14 * 864e5).limit(300).get();
  if (!old.empty) { const b = db.batch(); old.docs.forEach(d => b.delete(d.ref)); await b.commit(); }
  console.log("events sent:", evs.length);

  /* nag: every run (about every 5 minutes) remind staff whose shift tasks are not finished yet.
     morning shift 6:00–17:59, night shift 18:00–02:59 (after midnight it still counts as yesterday's night) */
  const nag = rh >= 6 && rh < 18 ? { sh: "m", date: rday } : rh >= 18 ? { sh: "n", date: rday } : rh < 3 ? { sh: "n", date: new Date(riyadh.getTime() - 864e5).toISOString().slice(0, 10) } : null;
  if (nag) {
    const prog = {}; (await db.collection("progress").where("date", "==", nag.date).get()).docs.forEach(d => { const x = d.data(); if (x.shift === nag.sh) prog[x.branch] = x; });
    const emps = {}; (await db.collection("employees").get()).docs.forEach(d => { const x = d.data(); if (x.email) emps[String(x.email).toLowerCase()] = x; });
    const shiftOf = em => { const m = members[em] || {}; if (m.shift === "m" || m.shift === "n") return m.shift; if (m.shift === "b") return ""; const v = String(((emps[em] || {}).extra || {})["الوردية المعتادة"] || "");
      return /صباح|morning/i.test(v) ? "m" : /مساء|مسائ|ليل|night|evening/i.test(v) ? "n" : ""; };
    let sentN = 0;
    for (const t of tokens) { const em = String(t.email || "").toLowerCase(); if (isAdminEmail(em)) continue;
      const mb = members[em] || {}, br = mb.branch || t.branch; if (!br) continue; const sh = shiftOf(em); if (sh && sh !== nag.sh) continue;
      const p = prog[br]; if (p && p.complete) continue;
      const en = t.lang === "en", left = p ? `${p.done}/${p.n}` : "";
      const title = en ? (nag.sh === "m" ? "Morning tasks not finished" : "Night tasks not finished") : (nag.sh === "m" ? "باقي مهام شفت الصباح" : "باقي مهام شفت الليل");
      const body = en ? `Finish today's tasks and close the daily count${left ? " (" + left + " done)" : ""}.` : `كمّل مهام اليوم وقفل الجرد${left ? " (خلصت " + left + ")" : ""}.`;
      if (await send(t, title, body)) sentN++; }
    console.log("nag reminders sent:", sentN);
  }

  /* expiry: once a day (first run after 9:00 Riyadh) tell each branch and the admin about batches expired or due within 7 days */
  if (rh >= 9) {
    const jr = db.doc("jobs/expiry"); const lastE = ((await jr.get()).data() || {}).last;
    if (lastE !== rday) {
      await jr.set({ last: rday, at: Date.now() });
      const today = new Date(rday + "T12:00:00Z"), byBr = {};
      (await db.collection("expiry").get()).docs.forEach(d => { const x = d.data(); if (!x.branch) return; let ex = 0, cr = 0; const names = [];
        Object.entries(x.items || {}).forEach(([n, ls]) => (ls || []).forEach(l => { if (!l || !l.d) return; const left = Math.round((new Date(l.d + "T12:00:00Z") - today) / 864e5);
          if (left < 0) { ex++; names.push(n); } else if (left <= 7) { cr++; names.push(n + " (" + left + ")"); } }));
        if (ex || cr) byBr[x.branch] = { ex, cr, names }; });
      let sentE = 0;
      for (const t of tokens) { const em = String(t.email || "").toLowerCase(), en = t.lang === "en";
        if (isAdminEmail(em)) { const brs = Object.entries(byBr); if (!brs.length) continue; const ex = brs.reduce((a, [, v]) => a + v.ex, 0), cr = brs.reduce((a, [, v]) => a + v.cr, 0);
          if (await send(t, en ? "Expiry alert" : "تنبيه صلاحية", (en ? `${ex} expired · ${cr} within 7 days — ` : `${ex} منتهي · ${cr} خلال 7 أيام — `) + brs.map(([b, v]) => `${b} (${v.ex + v.cr})`).join("، "))) sentE++; continue; }
        const br = (members[em] || {}).branch || t.branch, v = byBr[br]; if (!v) continue;
        if (await send(t, en ? "Expiry alert" : "تنبيه صلاحية", (en ? `${v.ex} expired · ${v.cr} within 7 days: ` : `${v.ex} منتهي · ${v.cr} خلال 7 أيام: `) + v.names.slice(0, 5).join("، "))) sentE++; }
      console.log("expiry alerts sent:", sentE);
    }
  }
}
if (mode !== "events") {
  const morning = mode === "remind-m";
  const staff = tokens.filter(t => !isAdminEmail(String(t.email || "").toLowerCase()));
  let n = 0;
  for (const t of staff) {
    const en = t.lang === "en";
    const title = en ? (morning ? "Morning shift tasks" : "Night shift tasks") : (morning ? "مهام شفت الصباح" : "مهام شفت الليل");
    const body = en ? `Time to do today's ${morning ? "morning" : "night"} tasks and close the daily inventory.` : `حان وقت مهام ${morning ? "شفت الصباح" : "شفت الليل"} اليوم وقفل الجرد اليومي.`;
    if (await send(t, title, body)) n++;
  }
  console.log(mode, "reminders sent:", n);
}
