/* Green Trends app server on Supabase (fast path). Logins and P&L book writing stay on Google Apps Script. */
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL"), { prepare: false, max: 4, idle_timeout: 30, connect_timeout: 10 });
const EXEC = "https://script.google.com/macros/s/AKfycbxm8jk6F32nN2UcBahKh_6RQl8j5xbIAD4j7qssGd_J5dZAfIE32sw5nm61mrdjwhjK/exec";
const BR = ["Potheri", "Guduvanchery", "Chengalpattu", "Urapakkam"];
const DEFAULTS = { slots: ["12:00", "14:00", "17:00", "19:00"], remindMin: 5, lateMin: 30, closingAlert: "11:00", gst: 5, woPer: 6, woMax: 4, templateVersion: 1 };
const DEN = [500, 200, 100, 50, 20, 10, 5, 2, 1];
const TZ = "Asia/Kolkata";
const J = (o) => sql.json(o == null ? null : o);
const N = (v) => { const x = parseFloat(String(v == null ? "" : v).replace(/[₹,\s]/g, "")); return isNaN(x) ? 0 : x; };
const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);
const sp = (s) => s.replace(/[  ]/g, " ");
const istDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const istTime = () => sp(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date())).toLowerCase();
const istHM = () => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
const stamp = () => { const d = new Date(), p = (o) => new Intl.DateTimeFormat("en-GB", Object.assign({ timeZone: TZ }, o)).format(d);
  return p({ day: "numeric" }) + " " + p({ month: "short" }) + ", " + sp(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", hour12: true }).format(d)); };
const ydayOf = () => istDay(new Date(Date.now() - 864e5));
const role = (u) => u.role === "owner" ? "controller" : u.role === "viewer" ? "owner" : u.role;
const meOf = (u) => ({ id: u.id, name: u.name || "", role: role(u), branch: u.branch || "" });
const err = (m) => { throw new Error(m); };

/* ---------- Google side (logins, P&L books) ---------- */
async function gas(fn, args) {
  const r = await fetch(EXEC, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ fn, args }) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
}
/* who is calling: the login is checked with Google once, then kept here and re-checked in the background every 10 minutes */
/* devices: every manager and owner login is tied to the phone or computer it is used on. A new device waits until the admin allows it.
   Logins made before the device check keep working on apps that are not updated yet, until GRACE_END. */
const GATED = (u) => u && (u.role === "manager" || u.role === "viewer");
const GRACE_END = Date.parse("2026-12-02T18:30:00Z");
async function who(tok, raw) {
  tok = String(tok || ""); if (tok.length < 20) err("SESSION");
  const r = await sql`select s.u, s.checked, s.dev, s.trusted, d.status from app_sessions s left join app_devices d on d.uid = s.u->>'id' and d.dev = s.dev where s.token = ${tok}`;
  const u = await whoU(tok, r);
  if (!raw && GATED(u)) { const x = r[0] || {};
    if (!x.dev) { if (!(x.trusted && Date.now() < GRACE_END)) err("DEVICE"); }
    else if (x.status !== "allowed") err(x.status === "blocked" ? "DEVICE_BLOCKED" : "DEVICE"); }
  return u;
}
async function whoU(tok, r) {
  const fresh = async () => { try { const u = await gas("appWho", [tok]); await sql`insert into app_sessions (token, u, checked) values (${tok}, ${J(u)}, now()) on conflict (token) do update set u = excluded.u, checked = now()`; return u; }
    catch (e) { if (e.message === "SESSION") await sql`delete from app_sessions where token = ${tok}`; throw e; } };
  if (r.length) { if (Date.now() - new Date(r[0].checked).getTime() > 6e5) { const p = fresh().catch(() => {}); try { EdgeRuntime.waitUntil(p); } catch (e) {} } return r[0].u; }
  return await fresh();
}
function can(u, b, write) {
  const r = role(u);
  if (r === "controller") return true;
  if (r === "owner") { if (write) err("The owner app is view only."); return true; }
  if (r === "manager") { if (u.branch !== b) err("You can only open your own branch."); return true; }
  err("No access.");
}
let READY = false;
async function ready() { if (READY) return true; READY = (await sql`select 1 from app_meta where key = 'imported'`).length > 0; return READY; }
const OPEN = ["appPing", "appTick", "appAll", "appImport"];
const ctrl = (u) => { if (u.role !== "owner") err("Only the admin can do this."); return u; };
const lock = (key, fn) => sql.begin(async (tx) => { await tx`select pg_advisory_xact_lock(hashtext(${key}))`; return fn(tx); });

/* ---------- data ---------- */
async function settings(q = sql) { const o = Object.assign({}, DEFAULTS); (await q`select key, value from app_settings`).forEach((r) => { o[r.key] = r.value; }); return o; }
/* a timed report opens 15 minutes before its time (2 pm opens at 1:45 pm) */
async function slotGate(u, d, slot) {
  if (role(u) !== "manager" || d !== istDay()) return;
  const i = ["s12", "s2", "s5", "s7"].indexOf(slot), t = ((await settings()).slots || DEFAULTS.slots)[i]; if (!t) return;
  const [h, m] = t.split(":").map(Number), open = h * 60 + m - 15;
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date()).split(":").map(Number);
  if (p[0] * 60 + p[1] < open) { const oh = Math.floor(open / 60), om = open % 60; err("The " + ({ s12: "12 pm", s2: "2 pm", s5: "5 pm", s7: "7 pm" }[slot]) + " report opens at " + ((oh % 12) || 12) + ":" + String(om).padStart(2, "0") + (oh < 12 ? " am" : " pm") + "."); }
}
async function staff(q = sql) { return (await q`select id, branch, name, section, target, added_by, added_at, note, des, pv from app_staff where status = 'active' order by ord`).map((x) => ({ id: x.id, branch: x.branch, name: x.name, g: x.section, t: x.target == null ? 0 : Number(x.target) || 0, des: x.des || "", pv: Number(x.pv) || 0,
  since: x.added_by !== "set-up" && x.added_at ? new Date(new Date(x.added_at).getTime() + 19800000).toISOString().slice(0, 10) : "",
  isNew: x.added_by !== "set-up" && x.added_by !== "controller" && String(x.note || "").indexOf("new") === 0 })); }
async function stock(b, q = sql) { const rows = b ? await q`select * from app_stock where branch = ${b} order by ord` : await q`select * from app_stock order by ord`;
  return rows.map((x) => ({ branch: x.branch, n: x.product, pid: x.pid || "", mrp: Number(x.mrp) || 0, c: Number(x.count) || 0, locked: !!x.locked, by: x.added_by || "" })); }
async function alerts(n, q = sql) { return (await q`select id, ts, branch, type, text, key, done from app_alerts order by seq desc limit ${n}`); }
async function getDay(b, d, q = sql) { const r = await q`select att, rep, clo, updated, by from app_days where branch = ${b} and date = ${d}`;
  return r.length ? { branch: b, date: d, att: r[0].att, rep: r[0].rep, clo: r[0].clo, updated: r[0].updated, by: r[0].by } : { branch: b, date: d, att: null, rep: null, clo: null }; }
async function putPart(q, b, d, part, obj, by) {
  if (["att", "rep", "clo"].indexOf(part) < 0) err("Unknown part.");
  if (JSON.stringify(obj).length > 250000) err("Too much in one day. Remove empty rows and try again.");
  const cur = await getDay(b, d, q); cur[part] = obj; const s = daySum(cur.att, cur.rep, cur.clo);
  await q`insert into app_days (branch, date, ${q(part)}, sum, updated, by) values (${b}, ${d}, ${J(obj)}, ${J(s)}, now(), ${by})
    on conflict (branch, date) do update set ${q(part)} = excluded.${q(part)}, sum = excluded.sum, updated = now(), by = excluded.by`;
}
async function alert(q, b, type, text, key) {
  if (key) { const r = await q`update app_alerts set ts = ${stamp()}, branch = ${b}, type = ${type}, text = ${text} where key = ${key} returning id`; if (r.length) return; }
  await q`insert into app_alerts (id, ts, branch, type, text, key, done) values (${uid()}, ${stamp()}, ${b}, ${type}, ${text}, ${key || ""}, false) on conflict do nothing`;
}
const doneKey = (q, key) => q`update app_alerts set done = true where key = ${key}`;
const log = (q, u, asName, b, d, what, detail) => q`insert into app_log (ts, who, in_app_of, branch, date, what, detail) values (${stamp()}, ${u.name || ""}, ${asName || ""}, ${b || ""}, ${d || ""}, ${what}, ${detail || ""})`;
/* the managers' inbox: one row per message; branch "*" goes to every branch */
async function note(q, b, kind, title, body, by, key) {
  if (key) await q`delete from app_inbox where key = ${key}`;
  await q`insert into app_inbox (id, ts, branch, kind, title, body, by, key) values (${uid()}, ${stamp()}, ${b}, ${kind}, ${String(title || "").slice(0, 140)}, ${String(body || "").slice(0, 2000)}, ${by || ""}, ${key || ""})`;
}
const dNice = (d) => { const p = String(d || "").split("-"); return p.length === 3 ? +p[2] + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+p[1] - 1] : d; };
/* closing report credit labels -> the P&L book category that holds them (the book only knows these "Received" heads) */
const CREDIT = { "Sitting (package paid in advance)": "Sales outside billing", "Sitting (chair rent)": "Sales outside billing", "Tips received": "Other income", "Commission received": "Other income", "Scrap / old items sold": "Other income", "Sales outside billing": "Sales outside billing", "Cash from owner": "Cash from owner", "Other income": "Other income" };
const bookCat = (c) => CREDIT[c] || c;
/* same lines Google writes into the DAY BOOK, worked out here so the review opens at once */
const BN = (v) => { const x = parseFloat(String(v == null ? "" : v).replace(/[₹,\s]/g, "")); return isNaN(x) ? 0 : x; };
const BCATS = [["milk|tea|coffee|snack|biscuit|water|sugar|pantry", "Pantry"], ["lunch|breakfast|dinner|food|meal", "Staff food"], ["flower|pooja|camphor|agarbathi|incense", "Pooja & flowers"],
  ["diesel|genset|petrol", "Generator fuel"], ["repair|service|plumb|electric", "Repairs & maintenance"], ["hostel|room|accommodation", "Accommodation expenses"], ["corporation|tax|licen", "Taxes & licences"],
  ["courier|parcel|transport|auto|bus", "Travel & courier"], ["clean|phenyl|harpic|broom|tissue", "Cleaning"], ["handover|hand over|handed|sir|owner", "Given to owner"]];
function guessCat(t, rules, cats) { const s = String(t || "").toLowerCase().trim(); if (!s) return "";
  if (rules[s]) return rules[s]; const k = Object.keys(rules).find((x) => x && s.indexOf(x) >= 0); if (k) return rules[k];
  const hit = BCATS.find(([re]) => new RegExp(re).test(s)); const g = hit ? hit[1] : "";
  if (!cats.length) return g; if (cats.indexOf(g) >= 0) return g; const near = cats.find((c) => g && c.toLowerCase().indexOf(g.toLowerCase().split(" ")[0]) >= 0); return near || ""; }
function bookLines(d, rules, cats, fix, gstS) {
  const rep = d.rep || {}, clo = d.clo || {}, att = (d.att || {}).att || {};
  const sn = rep.snaps && rep.snaps.cl, rws = (sn ? sn.data : rep.rows) || {}, mc = BN(sn ? sn.mcAmt : rep.mcAmt);
  let svc = 0; Object.keys(rws).forEach((n) => svc += BN((rws[n] || {}).svc) + BN((rws[n] || {}).man));
  /* net sales = the service sale of the closing report (+ member cards). The closing "Total sales" is the paid amount with GST, not net sales */
  const net = Math.round((svc + mc) * 100) / 100, gst = BN(gstS) || 5;
  const sumL = (a, f) => (a || []).reduce((t, r) => t + BN(r[f]), 0);
  const den = [500, 200, 100, 50, 20, 10, 5, 2, 1].reduce((t, x) => t + x * BN((clo.den || {})[x]), 0);
  const filled = (r) => Object.keys(r || {}).some((k) => k !== "y" && String(r[k] == null ? "" : r[k]).trim() !== "");
  const cash = [], key = (i, t) => i + "|" + String(t || "").toLowerCase().trim(); fix = fix || {};
  (clo.exp || []).filter(filled).forEach((r, i) => { const k2 = key("e" + i, r.t); cash.push({ k: k2, t: String(r.t || "Expense").toUpperCase(), out: BN(r.a), inn: "", cat: fix[k2] || guessCat(r.t, rules, cats), staff: "" }); });
  (clo.acc || []).filter(filled).forEach((r, i) => { if (!BN(r.d) && !BN(r.c) && !String(r.t || "").trim()) return; const k2 = key("a" + i, r.t);
    cash.push({ k: k2, t: String(r.t || (r.s ? "ADVANCE " + r.s : "")).toUpperCase(), out: BN(r.d) || "", inn: BN(r.c) || "", cat: fix[k2] || (r.s ? (cats.find((c) => /advance/i.test(c)) || "Salary advance") : guessCat(r.t, rules, cats)), staff: r.s || "" }); });
  const prods = []; Object.keys(rws).forEach((n) => (Array.isArray((rws[n] || {}).prod) ? rws[n].prod : []).forEach((p) => prods.push({ item: p.n, q: BN(p.q), p: BN(p.p), staff: n, mode: p.pay === "G-Pay" ? "UPI" : p.pay || "Cash" })));
  const atl = Object.keys(att).filter((n) => att[n] && (att[n].st === "off" || att[n].st === "lv")).map((n) => ({ staff: n, type: att[n].st === "off" ? "OFF" : "LEAVE" }));
  const sales = Object.keys(rws).map((n) => ({ n, s: BN((rws[n] || {}).svc) + BN((rws[n] || {}).man), bills: BN((rws[n] || {}).bills) })).filter((x) => x.s || x.bills);
  return { bill: [Math.round(net * (1 + gst / 100)), net, sumL(clo.card, "a"), sumL(clo.gpay, "a"), den], cash, prods, att: atl, sales };
}
/* the day as the P&L book reads it: net sales = the staff report's service sale (billing + manual) + member cards, not the paid total with GST */
function bookDay(day) { const x = JSON.parse(JSON.stringify(day || {})); x.clo = Object.assign({}, x.clo || {}, { totSales: "" });
  const fixRows = (r) => { Object.keys(r || {}).forEach((n) => { const v = r[n]; if (v && typeof v === "object") { v.svc = String(Math.round((BN(v.svc) + BN(v.man)) * 100) / 100); v.man = ""; } }); };
  const rep = x.rep || {}; if (rep.snaps && rep.snaps.cl) fixRows(rep.snaps.cl.data); fixRows(rep.rows);
  const tg = rep.snaps && rep.snaps.cl && rep.snaps.cl.data ? rep.snaps.cl.data : (rep.rows = rep.rows || {});
  (Array.isArray(rep.late) ? rep.late : []).forEach((it) => { if (!it || !it.n || !(BN(it.svc) || BN(it.bills))) return; const r = tg[it.n] = tg[it.n] || {};
    r.svc = String(Math.round((BN(r.svc) + BN(it.svc)) * 100) / 100); r.bills = String(BN(r.bills) + BN(it.bills)); });
  (Array.isArray(x.clo.acc) ? x.clo.acc : []).forEach((r) => { if (!r || !String(r.s || "").trim()) return; const nm = String(r.s).trim(), t = String(r.t || "").trim();
    const has = (" " + t.toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ").indexOf(" " + nm.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ") >= 0;
    r.t = has ? t || nm : (t ? t + " - " : "Advance - ") + nm; if (BN(r.d)) r.adv = 1; r.s = ""; });
  return x; }
/* the book works out the expected cash from "Billing gross"; the app from the closing's total sales (a package paid earlier, or a sitting
   paid by G-Pay, is in billing but not in the drawer). So the closing's total sales goes into "Billing gross", and the cash in the box on the 1st
   is the app's opening cash for the 1st. */
const totOf = (clo) => String((clo || {}).totSales == null ? "" : clo.totSales).trim() !== "" ? N(clo.totSales) : N((clo || {}).grossAuto);
function notesOf(v) { let left = Math.max(0, Math.round(N(v))); return DEN.map((d) => { const k = Math.floor(left / d); left -= k * d; return k; }); }
async function bookOpen1(b, ym) { const r = (await sql`select date, clo from app_days where branch = ${b} and date <= ${ym + "-01"} and date >= ${ym.slice(0, 5) + "01-01"} order by date desc limit 2`);
  const d1 = r.find((x) => x.date === ym + "-01"), prev = r.find((x) => x.date < ym + "-01");
  if (d1 && String((d1.clo || {}).openTyped || "").trim() !== "") return N(d1.clo.openTyped);
  if (prev && prev.clo && prev.clo.den) return DEN.reduce((t, x) => t + x * N(prev.clo.den[x]), 0); return null; }
async function bookCashOps(b, D, only) {
  const mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], mm = String(D.month || "").split(" "), mi = mons.indexOf(mm[0]); if (mi < 0) return [];
  const ym = mm[1] + "-" + String(mi + 1).padStart(2, "0"), sr = (D.layout || {}).srow || {}, ops = [];
  const rows = await sql`select date, clo from app_days where branch = ${b} and date like ${ym + "%"}`;
  rows.forEach((x) => { if (only && only.indexOf(x.date) < 0) return; const c = x.clo || {}; if (c.status !== "approved" && c.status !== "changed") return;
    const dn = Number(x.date.slice(8, 10)), bk = (D.days || []).find((y) => y.d === dn), t = totOf(c); if (!bk || !sr[dn] || !(t > 0) || !(bk.raw || []).some((v) => v !== null && v !== "")) return;
    if (Math.abs(N(bk.gross) - t) > 0.5) ops.push({ s: "DAY BOOK", r: Number(sr[dn]), c: 2, v: t }); });
  if (!only || only.some((d) => d.slice(8) === "01")) { const o = await bookOpen1(b, ym), nc = (D.notesCash || []).filter((x) => DEN.indexOf(N(x.note)) >= 0);
    if (o !== null && nc.length >= 9 && Math.abs(nc.reduce((t, x) => t + N(x.amt), 0) - o) > 0.5) { const k = notesOf(o); nc.forEach((x) => { const i = DEN.indexOf(N(x.note)); if (i >= 0) ops.push({ s: "SETUP", r: x.r, c: 7, v: k[i] }); }); } }
  /* a staff name written into "Spread over" by an older app (it breaks the month split): cleared */
  (D.cash || []).forEach((c) => { const sp = String(c.sp || "").trim(); if (sp && !/^\d+\s*month|^last month/i.test(sp)) ops.push({ s: "DAY BOOK", r: c.r, c: 9, v: "" }); });
  return ops; }
/* accounts-sheet rows marked "Bill of <day>" are sales; "Not sales" money in is not income */
function bookAutoFix(day) { const out = {}, filled = (r) => Object.keys(r || {}).some((k) => k !== "y" && String(r[k] == null ? "" : r[k]).trim() !== "");
  (((day || {}).clo || {}).acc || []).filter(filled).forEach((r, i) => { const k = String(r.k || ""), key = "a" + i + "|" + String(r.t || "").toLowerCase().trim();
    if (k.indexOf("late:") === 0) out[key] = "Sales outside billing"; else if (k === "ns" && N(r.c)) out[key] = "Cash from owner"; else if (r.adv) out[key] = "Staff advance"; });
  return out; }
/* what the app writes into the P&L book for a day — worked out the same way the book does, to check the book */
function bookExpect(day) {
  const x = bookDay(day), rep = x.rep || {}, clo = x.clo || {}, att = (x.att || {}).att || {};
  const sn = rep.snaps && rep.snaps.cl, rws = (sn ? sn.data : rep.rows) || {}, mc = N(sn ? sn.mcAmt : rep.mcAmt), sumL = (a, f) => (a || []).reduce((t, r) => t + N(r[f]), 0);
  const filled = (r) => Object.keys(r || {}).some((k) => k !== "y" && String(r[k] == null ? "" : r[k]).trim() !== "");
  let svc = 0, out = 0, inn = 0, prod = 0; const sales = {};
  Object.keys(rws).forEach((n) => { const v = rws[n] || {}; svc += N(v.svc); if (N(v.svc) || N(v.bills)) sales[String(n).trim().toLowerCase()] = { n, s: N(v.svc), b: N(v.bills) };
    (Array.isArray(v.prod) ? v.prod : []).forEach((p) => { prod += N(p.q) * N(p.p); }); });
  (clo.exp || []).filter(filled).forEach((r) => { out += N(r.a); });
  (clo.acc || []).filter(filled).forEach((r) => { if (!N(r.d) && !N(r.c) && !String(r.t || "").trim()) return; out += N(r.d); inn += N(r.c); });
  const offs = Object.keys(att).filter((n) => att[n] && (att[n].st === "off" || att[n].st === "lv")).map((n) => String(n).trim() + "|" + (att[n].st === "off" ? "OFF" : "LEAVE")).sort((p, q) => p.toLowerCase() < q.toLowerCase() ? -1 : 1);
  return { net: svc + mc, card: sumL(clo.card, "a"), upi: sumL(clo.gpay, "a"), den: DEN.reduce((t, d) => t + d * N((clo.den || {})[d]), 0), out, inn, prod, offs, sales, hasAtt: Object.keys(att).length > 0 };
}
/* the app's product names ("L'Oréal Absolut Repair Masque 250 g") and the P&L book's retail list ("Loreal Absolute Repair Mask") are written differently;
   each sold product is matched to the book's own name, because the book only accepts names from its list */
const PSYN = { masque: "mask", absolut: "absolute", conditionner: "conditioner", shampooing: "shampoo", serums: "serum", oils: "oil", creme: "cream" };
const PSTOP = new Set(["and", "with", "for", "the", "of", "paris", "professionnel", "professional", "new", "pro"]);
function pTok(x) { return String(x || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/l\s*['’`]?\s*oreal/g, "loreal").replace(/\d+(\.\d+)?\s*(ml|g|gm|gms|gram|grams|l|ltr|kg)\b/g, " ")
  .split(/[^a-z0-9]+/).filter((w) => w && !PSTOP.has(w) && !/^\d+$/.test(w)).map((w) => PSYN[w] || w); }
function pSize(x) { const m = /(\d+(?:\.\d+)?)\s*(ml|g|gm|gms|l|ltr|kg)\b/i.exec(String(x || "")); return m ? m[1] + m[2].toLowerCase().replace(/^gms?$/, "g") : ""; }
function pMatch(name, list) {
  const a = new Set(pTok(name)); if (!a.size) return null; let best = null, bs = 0;
  list.forEach((it) => { const t = pTok(it); if (!t.length) return; const hit = t.filter((w) => a.has(w)).length, all = hit === t.length;
    const za = pSize(name), zb = pSize(it), adj = za && zb ? (za === zb ? 5 : -30) : 0;
    const sc = (all ? 10 + t.length : hit / new Set(t.concat([...a])).size) + adj; if (sc > bs) { bs = sc; best = it; } });
  return bs >= 10 ? best : null; }
const RETAIL = {};
/* what the P&L book of this branch knows: its retail and salon-use (consumable) products, its staff, and its empty rows */
async function bookInfo(tok, b, fresh) { const c = RETAIL[b]; if (!fresh && c && Date.now() - c.t < 30 * 60e3) return c;
  let d = await gas("getBook", [tok, BR.indexOf(b)]); if (typeof d === "string") d = JSON.parse(d);
  const st = (d.stock || []).filter((x) => x && String(x.item || "").trim()), sr = d.staffRows || [];
  const o = { t: Date.now(), retail: st.filter((x) => x.type === "Retail").map((x) => String(x.item).trim()), cons: st.filter((x) => x.type !== "Retail").map((x) => String(x.item).trim()),
    freeRetail: ((d.stockFree || {}).Retail || []).slice(), staff: sr.filter((x) => String(x.name || "").trim()).map((x) => String(x.name).trim()), freeStaff: sr.filter((x) => !String(x.name || "").trim()).map((x) => x.r) };
  RETAIL[b] = o; return o; }
const pClean = (n) => String(n || "").replace(/\s*·\s*₹\s*[\d,]+\s*$/, "").trim();
/* products: same name → kept; written differently → the book's name; a salon-use product → left out; new → added to an empty retail row of the book.
   staff who sold but are not in the book's STAFF list → added to an empty staff row */
function bookPlan(day, info) { const miss = [], map = {}, add = {}, addSt = [], ops = []; let fr = info.freeRetail.slice(), fs = info.freeStaff.slice();
  const fix = (rows) => Object.keys(rows || {}).forEach((n) => { const v = rows[n]; if (!v || !Array.isArray(v.prod)) return;
    v.prod = v.prod.filter((p) => { const nm = String(p && p.n || "").trim(); if (!nm) return false; if (info.retail.indexOf(nm) >= 0) return true;
      const m = pMatch(nm, info.retail); if (m) { map[nm] = m; p.n = m; return true; }
      if (info.cons.indexOf(nm) >= 0 || pMatch(nm, info.cons)) { miss.push(nm + " (" + n + ")"); return false; }
      const cl = pClean(nm); if (add[cl]) { p.n = cl; return true; }
      const r = fr.shift(); if (!r) { miss.push(nm + " (" + n + ")"); return false; }
      add[cl] = r; ops.push({ s: "STOCK", r, c: 2, v: cl }); if (Number(p.p) > 0) ops.push({ s: "STOCK", r, c: 6, v: Number(p.p) }); p.n = cl; return true; }); });
  const rep = day.rep || {}, rows = (rep.snaps && rep.snaps.cl ? rep.snaps.cl.data : rep.rows) || {}; fix(rep.snaps && rep.snaps.cl ? rep.snaps.cl.data : null); fix(rep.rows);
  const low = info.staff.map((x) => x.toLowerCase());
  Object.keys(rows).forEach((n) => { const v = rows[n] || {}; if (!(BN(v.svc) || BN(v.man) || BN(v.bills) || (Array.isArray(v.prod) && v.prod.length))) return;
    if (low.indexOf(String(n).trim().toLowerCase()) >= 0) return; const r = fs.shift(); if (!r) return; ops.push({ s: "STAFF", r, c: 2, v: String(n).trim() }); addSt.push(n); low.push(String(n).trim().toLowerCase()); });
  return { miss, map, add: Object.keys(add), addSt, ops }; }
async function bookJob(tok, u, b, d, fix, replace) {
  const fin = async (st, msg, extra) => { try { await lock(b + "|" + d, async (tx) => { const clo = (await getDay(b, d, tx)).clo || {}; clo.book = st; clo.bookMsg = msg || ""; clo._v = (clo._v || 0) + 1; await putPart(tx, b, d, "clo", clo, u.name);
      if (st === "ok") await doneKey(tx, "book|" + b + "|" + d); else await alert(tx, b, "book", b + " " + dNice(d) + ": " + msg, "book|" + b + "|" + d);
      if (extra) await log(tx, u, "", b, d, "P&L book", extra); }); } catch (e) {} };
  try {
    const [day, s] = await Promise.all([getDay(b, d), settings()]);
    const s2 = Object.assign({}, s, { catRules: {} }); Object.keys(s.catRules || {}).forEach((k) => s2.catRules[k] = bookCat(s.catRules[k]));
    const bd = bookDay(day), fx = {}, fx0 = Object.assign(bookAutoFix(bd), fix || {}); Object.keys(fx0).forEach((k) => fx[k] = bookCat(fx0[k]));
    let r, n = 0;
    let pm = { miss: [], map: {}, add: [], addSt: [], ops: [] };
    try { pm = bookPlan(bd, await bookInfo(tok, b)); if (pm.ops.length) { await gas("save", [tok, BR.indexOf(b), pm.ops, ""]); delete RETAIL[b]; } } catch (e) { pm.ops = []; }
    for (;;) { try { r = await gas("appBookWrite", [tok, b, d, bd, s2, fx, replace]); break; } catch (e) { if (++n >= 3 || !/lock|timed out|busy/i.test(e.message)) throw e; await new Promise((ok) => setTimeout(ok, 4000)); } }
    if (r && r.needReplace) return await fin("replace", "the P&L book already has entries typed for this day. Open the day and tap Replace in P&L book.");
    try { let D = await gas("getBook", [tok, BR.indexOf(b)]); if (typeof D === "string") D = JSON.parse(D); const ops = await bookCashOps(b, D, [d]); if (ops.length) await gas("save", [tok, BR.indexOf(b), ops, ""]); } catch (e) {}
    const notes = [(r.missing || []).length ? "not in STAFF SALES: " + r.missing.join(", ") : "", Object.keys(pm.map).length ? "products matched: " + Object.keys(pm.map).map((k) => k + " → " + pm.map[k]).join("; ") : "", pm.add.length ? "added to the book's retail list: " + pm.add.join(", ") : "", pm.addSt.length ? "added to the book's staff list: " + pm.addSt.join(", ") : "", pm.miss.length ? "left out (not a retail product in the book): " + pm.miss.join(", ") : ""].filter(Boolean);
    await fin("ok", "", notes.join(" · ") || "written");
    if (pm.miss.length) try { await lock(b + "|" + d, async (tx) => { await alert(tx, b, "book", b + " " + dNice(d) + ": written to the P&L book, but these were left out because they are salon-use products in the book, not retail (or the book's retail list is full): " + pm.miss.join(", ") + ". If one was really sold, add it to the book's retail list and tap Replace in P&L book.", "bookp|" + b + "|" + d); }); } catch (e) {}
  } catch (e) { await fin("error", "could not write the P&L book (" + String(e.message || e).slice(0, 120) + "). Open the day and tap Try again."); }
}
async function setSetting(q, k, v) { await q`insert into app_settings (key, value) values (${k}, ${J(v)}) on conflict (key) do update set value = excluded.value`; }

/* my staff that another branch marked as working there today: { name: host branch } */
async function awayOf(b, d, q = sql) { const out = {};
  (await q`select branch, att from app_days where date = ${d} and branch <> ${b}`).forEach((r) => { ((r.att || {}).extra || []).forEach((x) => { if (x && x.from === b && x.n) out[x.n] = r.branch; }); });
  return out; }
/* product needs between branches (open ones and the last week's closed ones) */
async function reqList(q = sql) { return (await q`select id, branch, ts, by, product, qty, note, status, replies, extract(epoch from at) * 1000 as ms from app_reqs where status = 'open' or at > now() - interval '7 days' order by seq desc limit 60`).map((r) => Object.assign({}, r, { ms: Number(r.ms), qty: Number(r.qty) || 0 })); }
const weekOf = (d) => { const x = new Date(d + "T00:00:00Z"), k = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - k); return x.toISOString().slice(0, 10); };

/* the small summary of a branch-day (kept with every save) */
function daySum(att, rep, clo) {
  const sn = rep && rep.snaps && rep.snaps.cl, rws = (sn ? sn.data : rep && rep.rows) || {}, mc = N(sn ? sn.mcAmt : rep && rep.mcAmt);
  let svc = 0, bills = 0, prod = 0; const st = {}, stB = {}, stM = {}, stR = {}, prods = [], late = [];
  Object.keys(rws).forEach((n) => { const v = rws[n] || {}, s = N(v.svc) + N(v.man), bl = N(v.bills); svc += s; bills += bl; if (s) st[n] = s; if (bl) stB[n] = bl; if (N(v.mc)) stM[n] = N(v.mc); if (N(v.rev)) stR[n] = N(v.rev);
    (Array.isArray(v.prod) ? v.prod : []).forEach((p) => { if (p && p.od) { late.push({ d: String(p.od), n, p: { n: p.n, q: p.q, p: p.p, pay: p.pay } }); return; } prod += N(p.q) * N(p.p); prods.push({ n: p.n, q: p.q, p: p.p, staff: n, pay: p.pay }); }); });
  (Array.isArray(rep && rep.late) ? rep.late : []).forEach((x) => { if (x && x.d && x.n && (N(x.svc) || N(x.bills))) late.push({ d: String(x.d), n: String(x.n), a: N(x.svc), b: N(x.bills) }); });
  ((clo && clo.acc) || []).forEach((r) => { const k = String(r && r.k || ""); if (k.indexOf("late:") === 0 && (N(r.c) || N(r.d))) late.push({ d: k.slice(5), a: N(r.c) - N(r.d), acc: 1, t: String(r.t || "").trim() }); });
  const o = { svc, mc, net: svc + mc, bills, prod, prods, staff: st, staffB: stB, staffM: stM, staffR: stR, att: att && att.att || {}, status: clo && clo.status || "open", late, lateNet: late.reduce((t, x) => t + (x.p ? 0 : N(x.a)), 0), lateProd: late.reduce((t, x) => t + (x.p ? N(x.p.q) * N(x.p.p) : 0), 0), lateBills: late.reduce((t, x) => t + N(x.b), 0), waived: !!(clo && clo.waived), sent: !!(clo && clo.sentAt), slots: Object.keys(rep && rep.snaps || {}) };
  if (clo) { const sumL = (a, f) => (a || []).reduce((t, r) => t + N(r[f]), 0);
    Object.assign(o, { hasClo: true, den: DEN.reduce((t, d) => t + d * N((clo.den || {})[d]), 0), openTyped: String(clo.openTyped || "").trim(), tot: String(clo.totSales || "").trim() !== "" ? N(clo.totSales) : N(clo.grossAuto),
      exp: sumL(clo.exp, "a"), gp: sumL(clo.gpay, "a"), cd: sumL(clo.card, "a"), accC: sumL(clo.acc, "c"), accD: sumL(clo.acc, "d"),
      adv: (clo.acc || []).filter((r) => r.s && N(r.d)).map((r) => ({ n: r.s, a: N(r.d), t: r.t || "" })), expL: (clo.exp || []).filter((r) => N(r.a)).map((r) => ({ t: String(r.t || "").trim(), a: N(r.a) })), accL: (clo.acc || []).filter((r) => N(r.d) || N(r.c)).map((r) => ({ t: String(r.t || "").trim(), d: N(r.d), c: N(r.c), s: r.s || "", k: String(r.k || "") })), issues: clo.issues || [], note: clo.note || "", sentAt: clo.sentAt || "", closed: clo.closedAt || "" }); }
  return o;
}
async function sums(ym, b, q = sql) {
  const rows = b ? await q`select branch, date, sum from app_days where branch = ${b} and date like ${ym + "%"}`
    : await q`select branch, date, sum from app_days where date like ${ym + "%"} or sum->>'status' in ('sent', 'changed')`;
  return lateApply(rows.map((r) => Object.assign({}, r.sum || {}, { branch: r.branch, date: r.date })));
}
/* sales typed later for an earlier day (a product sold earlier, an earlier day's service, an earlier day's bill in the accounts sheet) are added to that day */
function lateApply(list) {
  const at = {}; list.forEach((x) => { at[x.branch + "|" + x.date] = x; });
  list.forEach((x) => { (Array.isArray(x.late) ? x.late : []).forEach((it) => { const y = at[x.branch + "|" + it.d]; if (!y || y === x) return;
    y.staff = Object.assign({}, y.staff || {}); y.staffB = Object.assign({}, y.staffB || {}); y.prods = (y.prods || []).slice(); y.lateL = (y.lateL || []).slice();
    if (it.p) { const v = N(it.p.q) * N(it.p.p); y.prod = N(y.prod) + v; y.prods.push({ n: it.p.n, q: it.p.q, p: it.p.p, staff: it.n, pay: it.p.pay, late: x.date }); y.lateIn = N(y.lateIn) + v; y.lateL.push({ from: x.date, kind: "prod", n: it.n, t: it.p.n, a: v }); return; }
    const a = N(it.a), b = N(it.b); y.svc = N(y.svc) + a; y.net = N(y.net) + a; y.bills = N(y.bills) + b; y.lateIn = N(y.lateIn) + a;
    if (it.n) { y.staff[it.n] = N(y.staff[it.n]) + a; if (b) y.staffB[it.n] = N(y.staffB[it.n]) + b; }
    y.lateL.push({ from: x.date, kind: it.acc ? "bill" : "svc", n: it.n || "", t: it.t || "", a, b }); }); });
  return list;
}
/* money from products that came into the drawer that day: products typed that day (even if sold on an earlier day), not ones moved in from a later day */
function prodCash(x) { const movedIn = (x.lateL || []).filter((l) => l.kind === "prod").reduce((t, l) => t + N(l.a), 0), typedLate = (x.late || []).filter((l) => l.p).reduce((t, l) => t + N(l.p.q) * N(l.p.p), 0);
  return N(x.prod) - movedIn + typedLate; }
function monthSums(list0, b, ym, full) {
  const list = list0.filter((x) => x.branch === b && String(x.date).slice(0, 7) === ym).sort((p, q) => p.date < q.date ? -1 : 1); let prev = null;
  const cashKeys = ["den", "openTyped", "tot", "exp", "gp", "cd", "accC", "accD", "adv", "expL", "accL", "issues", "note", "sentAt", "closed"];
  return list.map((x) => { const o = Object.assign({}, x); delete o.branch; delete o.hasClo;
    if (x.hasClo) { if (full) { const open = x.openTyped !== "" ? N(x.openTyped) : (prev || 0), bal = open + x.tot + prodCash(x) + x.accC - x.exp - x.accD - x.cd - x.gp;
        Object.assign(o, { open, opened: x.openTyped !== "", bal, ex: x.den ? x.den - bal : null }); } if (x.den) prev = x.den; }
    if (!full) cashKeys.forEach((k) => delete o[k]);
    return o; });
}

/* ================================================================== calls */
/* ---------- stock tracking helpers ---------- */
const KN = { opening: "opening count", daily: "daily check", monthly: "monthly count", touch: "check after a sale", receive: "count before new stock" };
const WO = ["Damaged", "Expired", "Tester", "Own use"];
const ADJ = { out: ["Sold to staff", "Used in the salon", "Given free", "Other"], in: ["Returned by staff", "Returned by client", "Found while counting", "Other"] };
const PAYS = ["Cash", "G-Pay", "Card", "From salary"];
const hashN = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
/* the 3 products to count at Close the day: costly ones, ones not counted for a while and ones that went missing before come up more often; nobody can tell which in advance */
async function stkPicks(b, d, rows, q = sql) {
  const last = {}, miss = {}; (await q`select pid, max(date) as d, sum(case when diff < 0 then 1 else 0 end)::int as m from app_counts where branch = ${b} and pid is not null group by pid`).forEach((x) => { last[x.pid] = x.d; miss[x.pid] = Number(x.m) || 0; });
  const days = (x) => x ? Math.max(0, (new Date(d) - new Date(x)) / 864e5) : 30;
  const pool = rows.filter((r) => r.pid && Number(r.count) > 0); if (!pool.length) return [];
  return pool.map((r) => ({ pid: r.pid, s: (1 + (Number(r.mrp) || 300) / 500) * (1 + days(last[r.pid]) / 5) * (1 + miss[r.pid] || 1) * (0.35 + (hashN(b + d + r.pid) % 1000) / 1000) }))
    .sort((a, c) => c.s - a.s).slice(0, 3).map((x) => x.pid);
}
async function stkSummary(b, q = sql) {
  const d = istDay(), rows = await q`select pid, product, count, mrp from app_stock where branch = ${b}`;
  const k = await q`select kind, max(date) as d from app_counts where branch = ${b} group by kind`, has = {}; k.forEach((x) => { has[x.kind] = x.d; });
  const tin = await q`select id, ts, from_b, items from app_transfers where to_b = ${b} and status = 'transit' order by seq`;
  const pend = await q`select id, ts, source, items from app_purchases where branch = ${b} and status = 'pending' order by seq`;
  return { opening: !!has.opening, monthly: !!has.monthly && String(has.monthly).slice(0, 7) === d.slice(0, 7), monthDue: !!has.opening && String(has.opening).slice(0, 7) !== d.slice(0, 7) && !(has.monthly && String(has.monthly).slice(0, 7) === d.slice(0, 7)),
    daily: has.daily === d || has.monthly === d || has.opening === d, picks: has.opening ? await stkPicks(b, d, rows, q) : [], tin, pend };
}
async function stkState(b, q = sql) {
  const [sk, sm, wo, tout, pu] = await Promise.all([stock(b, q), stkSummary(b, q),
    q`select id, ts, date, pid, product, qty, mrp, reason, status, decided_by from app_writeoffs where branch = ${b} order by seq desc limit 20`,
    q`select id, ts, to_b, items, status from app_transfers where from_b = ${b} order by seq desc limit 15`,
    q`select id, ts, source, items, status, decided_by from app_purchases where branch = ${b} order by seq desc limit 15`]);
  return Object.assign({ stock: sk, writeoffs: wo, sent: tout, purchases: pu }, sm);
}
/* the admin's decisions and the product list */
async function stkCtrl(op, f, by) {
  if (op === "decidePurchase") return lock("purchase|" + f.id, async (tx) => {
    const p = (await tx`select * from app_purchases where id = ${String(f.id || "")}`)[0]; if (!p) err("Purchase not found."); if (p.status !== "pending") err("Already decided.");
    if (f.ok) { const qn = {}; (Array.isArray(f.items) ? f.items : []).forEach((x) => { qn[x.pid] = Math.max(0, Math.round(N(x.q))); });
      const items = (p.items || []).map((x) => Object.assign({}, x, { q: qn[x.pid] === undefined ? x.q : qn[x.pid] }));
      for (const x of items) { if (!x.q) continue; const r = (await tx`select * from app_stock where branch = ${p.branch} and pid = ${x.pid}`)[0]; if (!r) continue;
        await tx`update app_stock set count = ${(Number(r.count) || 0) + x.q}, updated = ${stamp()} where branch = ${p.branch} and product = ${r.product}`;
        await tx`insert into app_moves (ts, date, branch, product, qty, reason, by, pid, kind) values (${stamp()}, ${istDay()}, ${p.branch}, ${r.product}, ${x.q}, ${"Purchase from " + p.source + " · approved"}, ${by}, ${x.pid}, 'purchase')`; }
      await tx`update app_purchases set status = 'approved', items = ${J(items)}, decided_by = ${by}, decided_ts = ${stamp()} where id = ${p.id}`;
      await note(tx, p.branch, "stock", "Stock from " + p.source + " approved", items.map((x) => x.n + " × " + x.q).join("\n") + "\nIt is now in your stock.", by); }
    else { await tx`update app_purchases set status = 'rejected', decided_by = ${by}, decided_ts = ${stamp()}, note = ${String(f.note || "").slice(0, 300)} where id = ${p.id}`;
      await note(tx, p.branch, "stock", "Stock from " + p.source + " not approved", (f.note ? String(f.note).slice(0, 300) + "\n" : "") + "Talk to the admin.", by); }
    await doneKey(tx, "pur|" + p.id); return { ok: true };
  });
  if (op === "decideWriteoff") return lock("wo|" + f.id, async (tx) => {
    const w = (await tx`select * from app_writeoffs where id = ${String(f.id || "")}`)[0]; if (!w) err("Write-off not found."); if (w.status !== "pending") err("Already decided.");
    await tx`update app_writeoffs set status = ${f.ok ? "accepted" : "rejected"}, decided_by = ${by}, decided_ts = ${stamp()} where id = ${w.id}`;
    if (!f.ok) { await tx`insert into app_counts (ts, date, branch, pid, product, kind, expected, counted, diff, value, by, status, note) values (${stamp()}, ${istDay()}, ${w.branch}, ${w.pid}, ${w.product}, 'writeoff', ${w.qty}, 0, ${-w.qty}, ${-w.qty * (Number(w.mrp) || 0)}, ${w.by}, 'open', ${"Write-off not accepted: " + w.reason})`;
      await note(tx, w.branch, "stock", "Write-off not accepted", w.product + " × " + w.qty + " (" + w.reason + ") is counted as missing.", by); }
    await doneKey(tx, "wo|" + w.id); return { ok: true };
  });
  if (op === "decideCount") { const st = ["accepted", "explained"].indexOf(f.status) >= 0 ? f.status : err("Pick what to do.");
    await sql`update app_counts set status = ${st}, decided_by = ${by}, note = ${String(f.note || "").slice(0, 300)} where id = ${Number(f.id) || 0}`; return { ok: true }; }
  if (op === "catalog") return lock("catalog", async (tx) => {
    const p = (await tx`select * from app_products where pid = ${String(f.pid || "")}`)[0]; if (!p) err("Product not found.");
    const name = String(f.name == null ? p.name : f.name).trim().replace(/\s+/g, " ") || err("Write the product name."), size = String(f.size == null ? p.size : f.size).trim().slice(0, 30), mrp = f.mrp == null ? Number(p.mrp) || 0 : Math.max(0, N(f.mrp));
    const disp = String(f.disp || "").trim().replace(/\s+/g, " ") || p.disp;
    if (disp !== p.disp && (await tx`select 1 from app_products where disp = ${disp} and pid <> ${p.pid}`).length) err("Another product already has this name.");
    await tx`update app_products set name = ${name}, size = ${size}, mrp = ${mrp}, disp = ${disp}, aliases = ${disp !== p.disp ? sql.array([...new Set([...(p.aliases || []), p.disp])]) : sql.array(p.aliases || [])} where pid = ${p.pid}`;
    await tx`update app_stock set product = ${disp}, mrp = ${mrp}, updated = ${stamp()} where pid = ${p.pid}`; return { ok: true };
  });
  if (op === "catadd") return lock("catalog", async (tx) => {
    const name = String(f.disp || "").trim().replace(/\s+/g, " "); if (!name) err("Write the product name."); const mrp = Math.max(0, N(f.mrp)), grp = Math.min(9, Math.max(1, Math.round(N(f.group)) || 7));
    if ((await tx`select 1 from app_products where disp = ${name}`).length) err("This product is already in the list.");
    const n = (await tx`select coalesce(max(ord), ${grp * 100}) as m from app_products where ord >= ${grp * 100} and ord < ${grp * 100 + 100}`)[0].m, ord = Number(n) + 1, pid = "R-" + ord;
    await tx`insert into app_products (pid, kind, brand, name, size, mrp, disp, ord) values (${pid}, 'retail', ${String(f.brand || "")}, ${name}, ${String(f.size || "")}, ${mrp}, ${name}, ${ord})`;
    for (const b of BR) await tx`insert into app_stock (branch, product, mrp, count, locked, updated, pid) values (${b}, ${name}, ${mrp}, 0, true, ${stamp()}, ${pid}) on conflict (branch, product) do update set pid = excluded.pid, mrp = excluded.mrp`;
    return { ok: true, pid };
  });
  err("Unknown change.");
}
/* ---------- devices ---------- */
function devLabel(i) { i = i || {}; const ua = String(i.ua || "");
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Android phone" : "Android tablet") : /Windows/.test(ua) ? "Windows computer"
    : /Macintosh|Mac OS X/.test(ua) ? (i.touch ? "iPad" : "Mac") : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux computer" : "Device";
  const br = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  let model = String(i.model || "").trim(); if (!model) model = ((ua.match(/Android [\d.]+; ([^;)]+)/) || [])[1] || "").replace(/ Build.*/, "").trim(); if (model === "K") model = "";
  return [os, model, br].filter(Boolean).join(" · "); }
async function ipPlace(ip) { if (!ip || /^(10\.|127\.|192\.168\.|::1)/.test(ip)) return "";
  try { const j = await (await fetch("https://ipwho.is/" + encodeURIComponent(ip), { signal: AbortSignal.timeout(2500) })).json(); if (!j || j.success === false) return "";
    return [[j.city, j.region].filter(Boolean).join(", "), j.connection && (j.connection.isp || j.connection.org)].filter(Boolean).join(" · ").slice(0, 120); } catch (e) { return ""; } }
const roleName = (u) => { const r = role(u); return r === "manager" ? (u.branch || "") + " manager" : r === "owner" ? "owner" : "admin"; };
const devRow = (d) => ({ uid: d.uid, dev: d.dev, name: d.name, role: d.role, branch: d.branch, phone: d.phone, label: d.label, status: d.status, first: d.first_at ? new Date(d.first_at).getTime() : 0,
  last: d.last_at ? new Date(d.last_at).getTime() : 0, closed: !!d.closed, ip: d.ip, place: d.place, by: d.decided_by, at: d.decided_at ? new Date(d.decided_at).getTime() : 0 });

const API = {
  /* consumables (things the salon uses up): each branch keeps its own count; the manager writes what was used, what came in, and counts */
  async appCons(tok, b, op, f) {
    const u = await who(tok); f = f || {}; const by = u.name || u.id, r = role(u), ym = istDay().slice(0, 7);
    const items = async (q = sql) => (await q`select cid, grp, name, ord from app_cons_items where active order by ord`).map((x) => ({ cid: x.cid, g: x.grp, n: x.name }));
    if (op === "all") { if (r === "manager") err("No access.");
      const [it, st, us] = await Promise.all([items(), sql`select branch, cid, count from app_cons_stock`, sql`select branch, cid, kind, sum(qty)::int as q from app_cons_moves where left(date, 7) = ${ym} and kind in ('used', 'received', 'count') group by branch, cid, kind`]);
      const S = {}, U = {}; st.forEach((x) => { (S[x.branch] = S[x.branch] || {})[x.cid] = x.count === null ? null : Number(x.count); });
      us.forEach((x) => { const o = (U[x.branch] = U[x.branch] || {}); (o[x.cid] = o[x.cid] || {})[x.kind] = Number(x.q) || 0; });
      return { items: it, stock: S, month: U, ym }; }
    if (BR.indexOf(b) < 0) err("Pick the branch.");
    const state = async (q = sql) => { const [it, st, us, mv] = await Promise.all([items(q), q`select cid, count from app_cons_stock where branch = ${b}`,
      q`select cid, kind, sum(qty)::int as q from app_cons_moves where branch = ${b} and left(date, 7) = ${ym} and kind in ('used', 'received', 'count') group by cid, kind`,
      q`select ts, name, qty, kind, reason, by from app_cons_moves where branch = ${b} order by id desc limit 40`]);
      const S = {}, U = {}; st.forEach((x) => { S[x.cid] = x.count === null ? null : Number(x.count); }); us.forEach((x) => { (U[x.cid] = U[x.cid] || {})[x.kind] = Number(x.q) || 0; });
      return { items: it, stock: S, month: U, moves: mv.map((m) => ({ ts: m.ts, n: m.name, q: Number(m.qty) || 0, k: m.kind, r: m.reason, by: m.by })) }; };
    if (op === "state") { can(u, b, false); return state(); }
    can(u, b, true);
    if (op === "add") { ctrl(u); const n = String(f.n || "").trim().slice(0, 80); if (!n) err("Type the name."); const g = f.g === "ck" ? "ck" : "salon";
      return lock("cons", async (tx) => { if ((await tx`select 1 from app_cons_items where lower(name) = ${n.toLowerCase()}`).length) err("This item is already in the list.");
        const base = g === "ck" ? 0 : 100, m = Number((await tx`select coalesce(max(ord), ${base}) as m from app_cons_items where ord >= ${base} and ord < ${base + 100}`)[0].m) + 1, cid = "C-" + String(m).padStart(3, "0");
        await tx`insert into app_cons_items (cid, grp, name, ord) values (${cid}, ${g}, ${n}, ${m})`;
        for (const x of BR) await tx`insert into app_cons_stock (branch, cid, count, updated) values (${x}, ${cid}, null, '') on conflict do nothing`;
        b = b || BR[0]; return state(tx); }); }
    return lock("cons|" + b, async (tx) => {
      const rows = await tx`select s.cid, s.count, i.name from app_cons_stock s join app_cons_items i using (cid) where s.branch = ${b}`, by2 = {}; rows.forEach((x) => { by2[x.cid] = x; });
      const list = (Array.isArray(f.items) ? f.items : []).filter((x) => x && by2[x.cid]).map((x) => ({ r: by2[x.cid], v: Math.round(Number(x.q)) })).filter((x) => Number.isFinite(x.v) && x.v >= 0);
      const put = async (r, c, qty, kind, reason) => { await tx`update app_cons_stock set count = ${c}, updated = ${stamp()} where branch = ${b} and cid = ${r.cid}`; r.count = c;
        if (qty || kind === "count") await tx`insert into app_cons_moves (ts, date, branch, cid, name, qty, kind, reason, by) values (${stamp()}, ${istDay()}, ${b}, ${r.cid}, ${r.name}, ${qty}, ${kind}, ${reason}, ${by})`; };
      if (op === "use") { const L = list.filter((x) => x.v > 0); if (!L.length) err("Type how many were used.");
        for (const x of L) { const c = x.r.count === null ? null : Number(x.r.count); if (c === null) err(x.r.name + " is not counted yet. Count it first."); if (x.v > c) err("Only " + c + " " + x.r.name + " left."); }
        for (const x of L) await put(x.r, Number(x.r.count) - x.v, -x.v, "used", "Used in the salon"); return state(tx); }
      if (op === "receive") { const src = ["CK", "Paris Corner", "Other"].indexOf(f.source) >= 0 ? f.source : err("Pick where it came from."); const L = list.filter((x) => x.v > 0); if (!L.length) err("Type how many came.");
        for (const x of L) await put(x.r, (Number(x.r.count) || 0) + x.v, x.v, "received", "Received from " + src + (f.bill ? " · bill " + String(f.bill).slice(0, 40) : ""));
        await alert(tx, b, "cons", b + " received consumables from " + src + ": " + L.map((x) => x.r.name + " × " + x.v).join(", "));
        return state(tx); }
      if (op === "count") { if (!list.length) err("Type the counts."); const diff = [];
        for (const x of list) { const c = x.r.count === null ? null : Number(x.r.count); if (c === x.v) { await put(x.r, x.v, 0, "count", "Counted · matches"); continue; }
          await put(x.r, x.v, c === null ? x.v : x.v - c, "count", c === null ? "First count" : "Counted · " + (x.v - c > 0 ? "+" : "") + (x.v - c)); if (c !== null) diff.push(x.r.name + " " + (x.v - c > 0 ? "+" : "") + (x.v - c)); }
        if (diff.length && r === "manager") await alert(tx, b, "cons", b + " counted consumables · not as expected: " + diff.join(", "));
        return state(tx); }
      err("Unknown change.");
    });
  },
  /* owner + admin: every stock movement of a month, newest first */
  async appMovesAll(tok, ym) {
    const u = await who(tok); if (role(u) === "manager") err("No access."); ym = /^\d{4}-\d{2}$/.test(String(ym)) ? ym : istDay().slice(0, 7);
    return (await sql`select ts, date, branch, product, pid, qty, kind, reason, by from app_moves where left(date, 7) = ${ym} order by id desc limit 400`).map((m) => ({ ts: m.ts, d: m.date, b: m.branch, n: m.product, pid: m.pid || "", q: Number(m.qty) || 0, k: m.kind || "", r: m.reason || "", by: m.by || "" }));
  },
  /* owner + admin: sales month by month (last 12 months) */
  async appMonths(tok) {
    const u = await who(tok); if (role(u) === "manager") err("No access.");
    const rows = await sql`select branch, left(date, 7) as ym, count(*)::int as days, sum(coalesce((sum->>'net')::numeric, 0) + coalesce((sum->>'lateNet')::numeric, 0))::float as net, sum(coalesce((sum->>'prod')::numeric, 0) + coalesce((sum->>'lateProd')::numeric, 0))::float as prod, sum(coalesce((sum->>'bills')::numeric, 0) + coalesce((sum->>'lateBills')::numeric, 0))::int as bills, sum(coalesce((sum->>'exp')::numeric, 0))::float as exp
      from app_days where date >= to_char(now() - interval '12 months', 'YYYY-MM') group by branch, left(date, 7) order by 2`;
    return rows.map((r) => ({ b: r.branch, ym: r.ym, days: r.days, net: r.net, prod: r.prod, bills: r.bills, exp: r.exp }));
  },
  /* the app says which phone or computer it is on, once per login; a new one waits for the admin */
  async appDevice(tok, dev, info, ip) {
    const u = await who(tok, true); dev = String(dev || ""); if (!/^[a-z0-9]{16,64}$/i.test(dev)) err("This device could not be recognised.");
    info = info && typeof info === "object" ? info : {};
    const inf = { ua: String(info.ua || "").slice(0, 400), model: String(info.model || "").slice(0, 60), plat: String(info.plat || "").slice(0, 40), scr: String(info.scr || "").slice(0, 20), touch: !!info.touch, lang: String(info.lang || "").slice(0, 20), q: Math.max(0, Math.round(Number(info.q) || 0)) };
    const s = (await sql`select dev, trusted from app_sessions where token = ${tok}`)[0] || {};
    if (s.dev && s.dev !== dev) err("DEVICE");
    if (!s.dev) await sql`update app_sessions set dev = ${dev} where token = ${tok}`;
    const r = role(u), lab = devLabel(inf), ipS = String(ip || "").slice(0, 60);
    let d = (await sql`select * from app_devices where uid = ${u.id} and dev = ${dev}`)[0];
    if (!d) {
      /* the same Android phone (same model, screen, language and browser) that was already allowed for this login: its browser forgot the app (private tab or cleared data) — let it in */
      const uaK = (x) => String(x || "").replace(/Chrome\/[\d.]+/, "Chrome").replace(/Version\/[\d.]+/, "Version");
      const same = GATED(u) && inf.model ? (await sql`select info from app_devices where uid = ${u.id} and status = 'allowed'`).some((x) => { const o = x.info || {}; return o.model === inf.model && o.scr === inf.scr && o.lang === inf.lang && uaK(o.ua) === uaK(inf.ua); }) : false;
      const auto = !GATED(u) ? "controller" : s.trusted ? "already signed in" : same ? "same phone as before" : "", place = await ipPlace(ipS);
      d = (await sql`insert into app_devices (uid, dev, name, role, branch, phone, info, label, status, ip, place, decided_by, decided_at, last_at, closed)
        values (${u.id}, ${dev}, ${u.name || ""}, ${r}, ${u.branch || ""}, ${u.phone || ""}, ${J(inf)}, ${lab}, ${auto ? "allowed" : "pending"}, ${ipS}, ${place}, ${auto}, ${auto ? new Date() : null}, now(), false)
        on conflict (uid, dev) do nothing returning *`)[0] || (await sql`select * from app_devices where uid = ${u.id} and dev = ${dev}`)[0];
      const nm = (u.name || u.phone || "Someone") + " (" + roleName(u) + ")", where = lab + (place ? " · " + place : "");
      const txt = auto === "same phone as before" ? nm + " opened the app again on the same phone (" + where + "). It was allowed. This phone keeps forgetting the app (a private tab or cleared data)."
        : auto === "already signed in" ? nm + " is using a device that was signed in before the device check: " + where + ". It was allowed. Block it in People if it is not theirs."
        : auto ? nm + " signed in on a new device: " + where + "." : nm + " is trying to sign in on a new device: " + where + ". Allow or block it in People.";
      await alert(sql, u.branch || "", "device", txt, same ? "devsame|" + u.id : "dev|" + u.id + "|" + dev);
      if (!same) { const p = gas("appDevMail", [tok, txt]).catch(() => {}); try { EdgeRuntime.waitUntil(p); } catch (e) { await p; } }
    } else {
      const place = ipS && ipS !== d.ip ? await ipPlace(ipS) : null;
      await sql`update app_devices set name = ${u.name || ""}, role = ${r}, branch = ${u.branch || ""}, info = ${J(inf)}, label = ${lab}, ip = ${ipS || d.ip}, place = coalesce(${place}, place) where uid = ${u.id} and dev = ${dev}`;
    }
    return { status: d.status };
  },
  /* the app is open (on) or closed (off) on this device: a visit runs from the first "on" until "off" or 3 minutes of silence */
  async appSeen(tok, dev, st, ip) {
    const u = await who(tok); const s = (await sql`select dev from app_sessions where token = ${tok}`)[0]; dev = (s && s.dev) || ""; if (!dev) return { ok: false };
    const d = (await sql`select ip from app_devices where uid = ${u.id} and dev = ${dev}`)[0]; if (!d) return { ok: false };
    const ipS = String(ip || "").slice(0, 60), on = st !== "off";
    const v = (await sql`select id, last_at, closed from app_visits where uid = ${u.id} and dev = ${dev} order by id desc limit 1`)[0];
    const live = v && !v.closed && Date.now() - new Date(v.last_at).getTime() < 180000;
    if (on) { if (live) await sql`update app_visits set last_at = now() where id = ${v.id}`;
      else { if (v && !v.closed) await sql`update app_visits set closed = true where id = ${v.id}`; await sql`insert into app_visits (uid, dev, ip) values (${u.id}, ${dev}, ${ipS})`; } }
    else if (live) await sql`update app_visits set last_at = now(), closed = true where id = ${v.id}`;
    const place = ipS && ipS !== d.ip ? await ipPlace(ipS) : null;
    await sql`update app_devices set last_at = now(), closed = ${!on}, ip = ${ipS || d.ip}, place = coalesce(${place}, place) where uid = ${u.id} and dev = ${dev}`;
    if (Math.random() < 0.02) await sql`delete from app_visits where open_at < now() - interval '90 days'`;
    return { ok: true };
  },
  /* admin: every device of every login, who is using the app now, and the visits of the last 14 days */
  async appDevices(tok) {
    ctrl(await who(tok));
    const ds = await sql`select * from app_devices order by first_at desc`;
    const vs = await sql`select uid, dev, open_at, last_at, closed from app_visits where open_at > now() - interval '14 days' order by id desc limit 3000`;
    return { now: Date.now(), devices: ds.map(devRow), visits: vs.map((v) => ({ uid: v.uid, dev: v.dev, o: new Date(v.open_at).getTime(), l: new Date(v.last_at).getTime(), c: !!v.closed })) };
  },
  async appDevOp(tok, op, f) {
    const me = ctrl(await who(tok)); f = f || {};
    const d = (await sql`select * from app_devices where uid = ${String(f.uid || "")} and dev = ${String(f.dev || "")}`)[0]; if (!d) err("Not found.");
    if (op === "allow" || op === "block") await sql`update app_devices set status = ${op === "allow" ? "allowed" : "blocked"}, decided_by = ${me.name || "Admin"}, decided_at = now() where uid = ${d.uid} and dev = ${d.dev}`;
    else if (op === "forget") { await sql`delete from app_devices where uid = ${d.uid} and dev = ${d.dev}`; await sql`delete from app_visits where uid = ${d.uid} and dev = ${d.dev}`; }
    else err("Unknown change.");
    if (op === "block" || op === "forget") await sql`delete from app_sessions where dev = ${d.dev} and u->>'id' = ${d.uid}`;
    await doneKey(sql, "dev|" + d.uid + "|" + d.dev);
    return API.appDevices(tok);
  },
  async appPing() { return { ok: true, at: istTime() }; },
  async appBoot(tok) {
    const u = await who(tok), me = meOf(u), today = istDay(), yday = ydayOf(), before = istDay(new Date(Date.now() - 2 * 864e5));
    const out = { me, today, yday, now: istTime(), branches: BR };
    if (me.role === "manager") {
      if (!me.branch) err("No branch is set for you yet. Ask the admin.");
      const [s, st, sk, d0, d1, d2, m, aw, rq] = await Promise.all([settings(), staff(), stock(me.branch), getDay(me.branch, today), getDay(me.branch, yday), getDay(me.branch, before), sums(today.slice(0, 7), me.branch), awayOf(me.branch, today), reqList()]);
      Object.assign(out, { settings: s, staff: st, stock: sk, day: d0, yesterday: d1, before: d2, month: monthSums(m, me.branch, today.slice(0, 7), false), away: aw, reqs: rq, stk: await stkSummary(me.branch) });
    } else { const [s, st, sk, al] = await Promise.all([settings(), staff(), stock(), alerts(80)]); Object.assign(out, { settings: s, staff: st, stock: sk, alerts: al }); }
    return out;
  },
  async appDay(tok, b, d) { const u = await who(tok); can(u, b, false); return getDay(b, d); },
  async appSave(tok, b, d, part, obj, asName) {
    const u = await who(tok); can(u, b, true); if (["att", "rep", "clo"].indexOf(part) < 0) err("Unknown part."); obj = obj || {};
    return lock(b + "|" + d, async (tx) => {
      const cur = (await getDay(b, d, tx))[part], cv = cur && cur._v || 0;
      if ((obj._v || 0) !== cv) return { conflict: true, part, data: cur };
      /* a day the admin opened by hand can be changed even after approval; it then needs approving again */
      const po0 = (await settings(tx)).pastOpen || {}, byHand = role(u) === "manager" && d < istDay() && ((po0.open || {})[b] || []).indexOf(d) >= 0;
      if (role(u) === "manager" && part === "clo" && cur && cur.status === "approved" && !byHand) err("This day is already approved. Ask the admin to change it.");
      /* a missed day: a manager may fill the report and attendance of the last 2 days, until the day is approved */
      if (role(u) === "manager" && (part === "rep" || part === "att") && d < istDay()) {
        const back = Math.round((Date.parse(istDay()) - Date.parse(d)) / 864e5);
        const cl = (await getDay(b, d, tx)).clo || {};
        if (cl.status === "approved" && !byHand) err("This day is already approved. Ask the admin to change it.");
        if (cl.status === "approved" && byHand) { cl.status = "changed"; cl._v = (cl._v || 0) + 1; await putPart(tx, b, d, "clo", cl, u.name || u.id); }
        const po = (await settings()).pastOpen || {}, opened = ((po.open || {})[b] || []).indexOf(d) >= 0;
        const missed = !(cur && cur.snaps && Object.keys(cur.snaps).length) && !(cl.status && cl.status !== "open" && cl.status !== "back");
        if (part === "rep" && !opened && !(back <= 2 && (!missed || po.auto !== false))) err("This day is closed. Ask the admin to open it for your branch.");
        if (part === "rep" && !(cur && cur.late) && !((cur && cur.snaps && Object.keys(cur.snaps).length))) obj.late = { by: u.name || u.id, on: istDay() };
        else if (cur && cur.late) obj.late = cur.late;
      }
      obj._v = cv + 1;
      if (role(u) === "manager" && part === "clo" && cur && (cur.status === "sent" || cur.status === "approved")) obj.status = "changed";
      await putPart(tx, b, d, part, obj, u.name || u.id);
      if (role(u) === "controller") await log(tx, u, asName || "", b, d, "edited " + part, "");
      return { ok: true, _v: obj._v };
    });
  },
  async appSendSlot(tok, b, d, slot) {
    const u = await who(tok); can(u, b, true); if (["s12", "s2", "s5", "s7"].indexOf(slot) < 0) err("Unknown report time.");
    await slotGate(u, d, slot);
    return lock(b + "|" + d, async (tx) => {
      const rep = (await getDay(b, d, tx)).rep || {}; rep.snaps = rep.snaps || {}; const was = !!rep.snaps[slot];
      rep.snaps[slot] = { at: was ? rep.snaps[slot].at : istTime(), fixed: was, data: rep.rows || {}, mcAmt: rep.mcAmt || "", list: rep.list || [] };
      rep._v = (rep._v || 0) + 1; await putPart(tx, b, d, "rep", rep, u.name || u.id);
      return { ok: true, at: rep.snaps[slot].at, _v: rep._v };
    });
  },
  /* a manager fixes the last report she sent, until the next one goes out; only the admin is told what changed */
  async appEditSlot(tok, b, d, slot, rows) {
    const u = await who(tok); if (role(u) !== "manager") err("Only the branch manager can edit a sent report."); can(u, b, true);
    const order = ["s12", "s2", "s5", "s7"], i = order.indexOf(slot); if (i < 0) err("Unknown report time."); if (d !== istDay()) err("Only today's reports can be edited.");
    rows = rows && typeof rows === "object" ? rows : {};
    return lock(b + "|" + d, async (tx) => {
      const rep = (await getDay(b, d, tx)).rep || {}, sn = (rep.snaps || {})[slot]; if (!sn) err("This report is not sent yet.");
      if (order.slice(i + 1).some((k) => (rep.snaps || {})[k]) || (rep.snaps || {}).cl) err("The next report is already sent. This one can no longer be edited.");
      const F = { tgt: "target", svc: "service", man: "manual", bills: "bills", kids: "kids cut", mc: "mem cards", rev: "reviews" }, old = sn.data || {}, out = {}, ch = [], clean = (v) => { const x = String(v === undefined || v === null ? "" : v).replace(/[^\d.]/g, ""); return x; };
      [...new Set(Object.keys(old).concat((sn.list || []).map((p) => p.n)))].forEach((n) => { const o = old[n] || {}, nw = rows[n] || {}, r = Object.assign({}, o);
        Object.keys(F).forEach((f) => { if (!(f in nw)) return; const v = clean(nw[f]); if (String(o[f] || "") !== v && !(Number(o[f] || 0) === Number(v || 0))) ch.push(n + " " + F[f] + " " + (o[f] || 0) + " → " + (v || 0)); r[f] = v; });
        out[n] = r; });
      if (!ch.length) return { ok: true, same: true, _v: rep._v || 0 };
      const rate = Number((await settings(tx)).mcRate) || 95, list = sn.list || [];
      sn.data = out; sn.mcAmt = String(list.reduce((t, p) => t + (Number((out[p.n] || {}).mc) || 0), 0) * rate); sn.edited = istTime(); sn.editedBy = u.name || u.id;
      rep.snaps[slot] = sn; rep._v = (rep._v || 0) + 1; await putPart(tx, b, d, "rep", rep, u.name || u.id);
      const t = { s12: "12 pm", s2: "2 pm", s5: "5 pm", s7: "7 pm" }[slot];
      await alert(tx, b, "repedit", b + " edited the " + t + " report after sending it · " + ch.slice(0, 12).join(" · ") + (ch.length > 12 ? " · +" + (ch.length - 12) + " more" : ""));
      return { ok: true, _v: rep._v, edited: sn.edited, mcAmt: sn.mcAmt, data: out };
    });
  },
  /* a manager skips a report time; the admin and the owner are told */
  async appSkipSlot(tok, b, d, slot) {
    const u = await who(tok); can(u, b, true); if (["s12", "s2", "s5", "s7"].indexOf(slot) < 0) err("Unknown report time.");
    await slotGate(u, d, slot);
    return lock(b + "|" + d, async (tx) => {
      const rep = (await getDay(b, d, tx)).rep || {}; rep.snaps = rep.snaps || {}; rep.skip = rep.skip || {};
      if (rep.snaps[slot]) err("This report is already sent.");
      if (!rep.skip[slot]) { rep.skip[slot] = { at: istTime(), by: u.name || u.id }; rep._v = (rep._v || 0) + 1; await putPart(tx, b, d, "rep", rep, u.name || u.id);
        const t = { s12: "12 pm", s2: "2 pm", s5: "5 pm", s7: "7 pm" }[slot];
        await alert(tx, b, "skip", b + " skipped the " + t + " report (" + d + ") · " + (u.name || "manager"), "skip|" + b + "|" + d + "|" + slot); }
      return { ok: true, skip: rep.skip, _v: rep._v };
    });
  },
  async appSendClosing(tok, b, d, issues) {
    const u = await who(tok); can(u, b, true);
    return lock(b + "|" + d, async (tx) => {
      const day = await getDay(b, d, tx), clo = day.clo || {}, rep = day.rep || {};
      const po1 = (await settings(tx)).pastOpen || {}, byHand1 = role(u) === "manager" && d < istDay() && ((po1.open || {})[b] || []).indexOf(d) >= 0;
      if (clo.status === "approved" && !byHand1) err("This day is already approved.");
      clo.status = "sent"; clo.issues = (issues || []).slice(0, 30).map(String); clo.late = d !== istDay();
      clo.sentAt = istTime() + (clo.late ? ((day.rep || {}).late ? ", day filled late " + istDay().slice(8) + "/" + istDay().slice(5, 7) : ", next day") : ""); clo._v = (clo._v || 0) + 1;
      rep.snaps = rep.snaps || {}; rep.snaps.cl = { at: istTime(), data: rep.rows || {}, mcAmt: rep.mcAmt || "", list: rep.list || [] }; rep._v = (rep._v || 0) + 1;
      await putPart(tx, b, d, "clo", clo, u.name || u.id); await putPart(tx, b, d, "rep", rep, u.name || u.id);
      await alert(tx, b, "closing", b + " sent the " + d + " closing" + (clo.late ? ((day.rep || {}).late ? " late · the whole day was filled in afterwards" : " late") : "") + (clo.issues.length ? " · " + clo.issues.length + " to check" : ""), "clo|" + b + "|" + d);
      return { ok: true, sentAt: clo.sentAt, _v: clo._v };
    });
  },
  async appStaffOp(tok, b, op, f) {
    const u = await who(tok); can(u, b, true); f = f || {};
    return lock("staff", async (tx) => {
      if (op === "add") {
        const n = String(f.name || "").trim(); if (!n) err("Write the name."); if (["G", "L", "O", "H"].indexOf(f.g) < 0) err("Pick the section.");
        await tx`insert into app_staff (id, branch, name, section, target, status, added_by, added_at, note, des) values (${uid()}, ${b}, ${n}, ${f.g}, null, 'active', ${u.name || u.id}, ${new Date().toISOString()}, 'new', ${String(f.des || "").slice(0, 40)})`;
        if (role(u) === "manager") await alert(tx, b, "staff", b + " added new staff: " + n + " (" + ({ G: "Gents SSP", L: "Ladies SSP", O: "OM", H: "HK" })[f.g] + ")");
      } else if (op === "remove") {
        const r = (await tx`select * from app_staff where id = ${f.id || ""} and branch = ${b}`)[0]; if (!r) err("Not found."); if (!f.reason) err("Pick a reason.");
        await tx`update app_staff set status = 'removed', note = ${"removed: " + f.reason + (f.note ? " · " + f.note : "")} where id = ${r.id}`;
        if (role(u) === "manager") await alert(tx, b, "staff", b + " removed " + r.name + " from the staff list: " + f.reason + (f.note ? " · " + f.note : ""));
      } else if (op === "section") {
        if (["G", "L", "O", "H"].indexOf(f.g) < 0) err("Pick the section.");
        const r = (await tx`select * from app_staff where id = ${f.id || ""} and branch = ${b}`)[0]; if (!r) err("Not found.");
        if (r.section !== f.g) { const SN = { G: "Gents SSP", L: "Ladies SSP", O: "OM", H: "HK" };
          await tx`update app_staff set section = ${f.g} where id = ${r.id}`;
          if (role(u) === "manager") await alert(tx, b, "staff", b + " changed " + r.name + " from " + SN[r.section] + " to " + SN[f.g]); }
      } else if (op === "des") {
        const r = (await tx`select id from app_staff where id = ${f.id || ""} and branch = ${b}`)[0]; if (!r) err("Not found.");
        await tx`update app_staff set des = ${String(f.des || "").slice(0, 40)} where id = ${r.id}`;
      } else if (op === "pic") {
        const r = (await tx`select id from app_staff where id = ${f.id || ""} and (branch = ${b} or ${role(u) === "controller"})`)[0]; if (!r) err("Not found.");
        const pic = f.pic ? String(f.pic) : null; if (pic && (!/^data:image\/(jpeg|png|webp);base64,/.test(pic) || pic.length > 120000)) err("This photo could not be saved.");
        await tx`update app_staff set pic = ${pic}, pv = coalesce(pv, 0) + 1 where id = ${r.id}`;
      } else if (op === "edit" && role(u) === "controller") {
        const r = (await tx`select * from app_staff where id = ${f.id || ""}`)[0]; if (!r) err("Not found.");
        const name = f.name ? String(f.name).trim() : r.name, sec = f.g || r.section, br = f.branch || r.branch, t = f.t === undefined ? r.target : (f.t === "" ? null : N(f.t));
        await tx`update app_staff set name = ${name}, section = ${sec}, branch = ${br}, target = ${t}, note = '', des = ${f.des === undefined ? r.des : String(f.des).slice(0, 40)} where id = ${r.id}`;
      } else err("Unknown change.");
      return staff(tx);
    });
  },
  async appStockOp(tok, b, op, f) {
    const u = await who(tok); can(u, b, true); f = f || {};
    return lock("stock|" + b, async (tx) => {
      let r = (await tx`select * from app_stock where branch = ${b} and product = ${f.n || ""}`)[0];
      if (!r && f.n) { const p = (await tx`select pid from app_products where ${String(f.n)} = any(aliases)`)[0]; if (p) r = (await tx`select * from app_stock where branch = ${b} and pid = ${p.pid}`)[0]; }
      if (r) f.n = r.product;
      const move = (qty, reason, kind) => tx`insert into app_moves (ts, date, branch, product, qty, reason, by, pid, kind) values (${stamp()}, ${istDay()}, ${b}, ${f.n}, ${qty}, ${reason}, ${u.name || u.id}, ${r ? r.pid : null}, ${kind || ""})`;
      if (op === "ask") { const n = String(f.n || "").trim(); if (!n) err("Write the product name.");
        await alert(tx, b, "product", b + " asked to add \"" + n + "\" to the product list" + (f.note ? " · " + String(f.note).slice(0, 200) : "")); return stock(b, tx); }
      if (op === "add" && role(u) === "controller") { if (r) err("Already in the list.");
        await tx`insert into app_stock (branch, product, mrp, count, locked, updated) values (${b}, ${f.n}, ${N(f.mrp)}, ${Math.round(N(f.q))}, true, ${stamp()})`; await move(Math.round(N(f.q)), "Added by admin"); return stock(b, tx); }
      if (op === "lock" && role(u) === "controller") { await tx`update app_stock set locked = true where branch = ${b}`; return stock(b, tx); }
      if (op === "sale" && !r && f.isNew) {
        const n = String(f.n || "").trim().replace(/\s+/g, " "), pr = N(f.p), q = Math.max(1, Math.round(N(f.q))); if (!n) err("Write the product name."); if (!pr) err("Type the price.");
        await tx`insert into app_stock (branch, product, mrp, count, locked, updated, added_by) values (${b}, ${n}, ${pr}, 0, false, ${stamp()}, ${u.name || u.id}) on conflict (branch, product) do nothing`;
        await tx`insert into app_moves (ts, date, branch, product, qty, reason, by) values (${stamp()}, ${istDay()}, ${b}, ${n}, ${-q}, ${"New product · sold by " + (f.staff || "?") + (f.pay ? " · " + f.pay : "")}, ${u.name || u.id})`;
        await alert(tx, b, "newprod", b + " added a new product in the report: " + n + " · ₹" + pr + (f.staff ? " · sold by " + f.staff : ""), "np|" + b + "|" + n.toLowerCase());
        return stock(b, tx); }
      if (op === "pedit" && role(u) === "controller") { if (!r) err("Product not found."); const nn = String(f.nn || "").trim().replace(/\s+/g, " ") || r.product;
        if (nn !== r.product && (await tx`select 1 from app_stock where branch = ${b} and product = ${nn}`).length) err("A product with this name is already in the list.");
        const nm = N(f.mrp) || Number(r.mrp) || 0;
        await tx`update app_stock set product = ${nn}, mrp = ${nm}, added_by = '', updated = ${stamp()} where branch = ${b} and product = ${r.product}`;
        if (nn !== r.product || nm !== Number(r.mrp)) await note(tx, b, "stock", "Product changed by the admin", r.product + " · ₹" + Number(r.mrp) + "  →  " + nn + " · ₹" + nm, u.name);
        await tx`update app_alerts set done = true where key = ${"np|" + b + "|" + r.product.toLowerCase()}`; return stock(b, tx); }
      if (op === "premove" && role(u) === "controller") { if (!r) err("Product not found.");
        await tx`delete from app_stock where branch = ${b} and product = ${r.product}`; await move(0, "Removed from the list by the admin");
        await note(tx, b, "stock", "Product removed by the admin", r.product + " is no longer in your list.", u.name);
        await tx`update app_alerts set done = true where key = ${"np|" + b + "|" + r.product.toLowerCase()}`; return stock(b, tx); }
      if (!r) err("Product not found.");
      const c = Number(r.count) || 0, q = Math.round(N(f.q));
      if (op === "mrp" && role(u) === "controller") await tx`update app_stock set mrp = ${N(f.mrp)}, updated = ${stamp()} where branch = ${b} and product = ${r.product}`;
      else {
        if (q <= 0) err("Pieces must be a whole number.");
        if ((op === "plus" || op === "minus") && role(u) !== "controller") err("Use Receive stock or Write off in Stock.");
        if (op === "plus") { await tx`update app_stock set count = ${c + q}, updated = ${stamp()} where branch = ${b} and product = ${r.product}`; await move(q, "Received" + (f.bill ? " · bill " + f.bill : ""));
          await alert(tx, b, "stock", b + " received stock: " + f.n, "rcv|" + b + "|" + f.n + "|" + istDay()); }
        else if (op === "minus" || op === "sale") { if (op === "minus" && q > c) err("Only " + c + " in stock."); if (op === "minus" && !f.reason) err("Pick a reason.");
          await tx`update app_stock set count = ${Math.max(0, c - q)}, updated = ${stamp()} where branch = ${b} and product = ${r.product}`; await move(-q, op === "sale" ? "Sold by " + (f.staff || "?") + (f.pay ? " · " + f.pay : "") : f.reason, op === "sale" ? "sale" : "");
          if (op === "sale" && q > c) await alert(tx, b, "stockmiss", b + " sold " + q + " × " + r.product + " but the app had only " + c + " · stock that came in without being entered, or a count mistake", "zero|" + b + "|" + r.product + "|" + istDay());
          if (op === "minus") await alert(tx, b, "stock", b + " took " + q + " × " + f.n + " out of stock: " + f.reason); }
        else if (op === "unsale") { await tx`update app_stock set count = ${c + q}, updated = ${stamp()} where branch = ${b} and product = ${r.product}`; await move(q, "Sale removed", "sale"); }
        else err("Unknown change.");
      }
      return stock(b, tx);
    });
  },
  /* ---------- stock tracking: every change is a record; counts are compared with what the app expects ---------- */
  async appStock(tok, b, op, f) {
    const u = await who(tok); f = f || {}; const by = u.name || u.id, isC = role(u) === "controller";
    if (op === "state") { can(u, b, false); return stkState(b); }
    if (op === "decidePurchase" || op === "decideWriteoff" || op === "decideCount" || op === "catalog" || op === "catadd") { ctrl(u); return stkCtrl(op, f, by); }
    can(u, b, true); if (BR.indexOf(b) < 0) err("Pick the branch.");
    return lock("stock|" + b, async (tx) => {
      const rows = await tx`select * from app_stock where branch = ${b}`, byPid = {}; rows.forEach((r) => { if (r.pid) byPid[r.pid] = r; });
      const get = (pid) => byPid[pid] || err("Product not found.");
      const pcs = (v) => { const n = Math.round(N(v)); if (n < 0 || String(v).trim() === "") err("Type the number of pieces."); return n; };
      const put = async (r, c, qty, kind, reason, ref) => { await tx`update app_stock set count = ${c}, updated = ${stamp()} where branch = ${b} and product = ${r.product}`; r.count = c;
        if (qty) await tx`insert into app_moves (ts, date, branch, product, qty, reason, by, pid, kind) values (${stamp()}, ${istDay()}, ${b}, ${r.product}, ${qty}, ${reason}, ${by}, ${r.pid}, ${kind})`; };
      const check = async (r, counted, kind, note) => { const exp = Number(r.count) || 0, diff = counted - exp, val = diff * (Number(r.mrp) || 0);
        await tx`insert into app_counts (ts, date, branch, pid, product, kind, expected, counted, diff, value, by, status, note) values (${stamp()}, ${istDay()}, ${b}, ${r.pid}, ${r.product}, ${kind}, ${exp}, ${counted}, ${diff}, ${val}, ${by}, ${diff !== 0 && kind !== "opening" ? "open" : "ok"}, ${note || ""})`;
        if (diff !== 0) await put(r, counted, diff, "count", (kind === "opening" ? "Opening count" : "Counted") + " · " + (diff > 0 ? "+" : "") + diff, "");
        return { r, exp, diff, val }; };
      const tell = async (list, kind) => { const bad = list.filter((x) => x.diff !== 0 && kind !== "opening"); if (!bad.length) return;
        const miss = bad.filter((x) => x.diff < 0), mv = -miss.reduce((t, x) => t + x.val, 0), ex = bad.filter((x) => x.diff > 0);
        await alert(tx, b, "stockmiss", b + (miss.length ? " · " + (-miss.reduce((t, x) => t + x.diff, 0)) + " piece(s) missing, ₹" + Math.round(mv) + ": " + miss.map((x) => x.r.product + " (" + x.diff + ")").join(", ") : "") + (ex.length ? (miss.length ? " · " : " · ") + "more than expected: " + ex.map((x) => x.r.product + " (+" + x.diff + ")").join(", ") : "") + " · " + KN[kind]); };
      if (op === "count") {
        const kind = ["opening", "daily", "monthly", "touch"].indexOf(f.kind) >= 0 ? f.kind : err("Pick the count.");
        const items = Array.isArray(f.items) ? f.items : []; if (!items.length) err("Type the counts.");
        if (kind === "opening" && (await tx`select 1 from app_counts where branch = ${b} and kind = 'opening' limit 1`).length) err("The opening count is already done.");
        const out = []; for (const it of items) out.push(await check(get(it.pid), pcs(it.c), kind));
        await tell(out, kind); return stkState(b, tx);
      }
      if (op === "receive") {
        const src = ["CK", "Paris Corner", "Other"].indexOf(f.source) >= 0 ? f.source : err("Pick where the stock came from.");
        const items = (Array.isArray(f.items) ? f.items : []).filter((x) => x && x.pid); if (!items.length) err("Add the products that came.");
        const photos = (Array.isArray(f.photos) ? f.photos : []).slice(0, 6); if (!photos.length) err("Add a photo of the bill.");
        const list = [], chk = [];
        for (const it of items) { const r = get(it.pid), q = pcs(it.q); if (!q) err("Type how many came for " + r.product + "."); chk.push(await check(r, pcs(it.before), "receive", "before the new stock"));
          list.push({ pid: r.pid, n: r.product, q, mrp: Number(r.mrp) || 0 }); }
        await tell(chk, "receive");
        const id = uid(), pc = list.reduce((t, x) => t + x.q, 0), val = list.reduce((t, x) => t + x.q * x.mrp, 0);
        await tx`insert into app_purchases (id, ts, date, branch, source, photos, items, status, by, note) values (${id}, ${stamp()}, ${istDay()}, ${b}, ${src}, ${J(photos)}, ${J(list)}, 'pending', ${by}, ${String(f.note || "").slice(0, 300)})`;
        await alert(tx, b, "purchase", b + " received stock from " + src + ": " + list.length + " product(s), " + pc + " piece(s), ₹" + Math.round(val) + " at MRP · waiting for your approval", "pur|" + id);
        return stkState(b, tx);
      }
      if (op === "send") {
        const to = BR.indexOf(f.to) >= 0 && f.to !== b ? f.to : err("Pick the branch it goes to.");
        const items = (Array.isArray(f.items) ? f.items : []).filter((x) => x && x.pid); if (!items.length) err("Add the products you are sending.");
        const list = []; for (const it of items) { const r = get(it.pid), q = pcs(it.q), c = Number(r.count) || 0; if (!q) err("Type how many for " + r.product + "."); if (q > c) err("Only " + c + " " + r.product + " in stock.");
          await put(r, c - q, -q, "transfer", "Sent to " + to); list.push({ pid: r.pid, n: r.product, q, mrp: Number(r.mrp) || 0 }); }
        const id = uid(); await tx`insert into app_transfers (id, ts, date, from_b, to_b, items, status, by) values (${id}, ${stamp()}, ${istDay()}, ${b}, ${to}, ${J(list)}, 'transit', ${by})`;
        await note(tx, to, "stock", "Stock coming from " + b, list.map((x) => x.n + " × " + x.q).join("\n") + "\nConfirm what reaches you in Stock.", by, "tr|" + id);
        await alert(tx, b, "transfer", b + " sent stock to " + to + ": " + list.map((x) => x.n + " × " + x.q).join(", "), "tr|" + id);
        return stkState(b, tx);
      }
      if (op === "gotTransfer") {
        const t = (await tx`select * from app_transfers where id = ${String(f.id || "")}`)[0]; if (!t || t.to_b !== b) err("Transfer not found."); if (t.status !== "transit") err("Already confirmed.");
        const got = {}; (Array.isArray(f.items) ? f.items : []).forEach((x) => { got[x.pid] = pcs(x.got); });
        const items = (t.items || []).map((x) => Object.assign({}, x, { got: got[x.pid] === undefined ? err("Type how many " + x.n + " reached you.") : got[x.pid] }));
        for (const x of items) { const r = byPid[x.pid]; if (r && x.got) await put(r, (Number(r.count) || 0) + x.got, x.got, "transfer", "Received from " + t.from_b); }
        const bad = items.filter((x) => x.got !== x.q), st = bad.length ? "mismatch" : "received";
        await tx`update app_transfers set items = ${J(items)}, status = ${st}, recv_by = ${by}, recv_ts = ${stamp()} where id = ${t.id}`;
        await tx`delete from app_inbox where key = ${"tr|" + t.id}`;
        if (bad.length) await alert(tx, b, "transfer", "Transfer " + t.from_b + " → " + b + " does not match: " + bad.map((x) => x.n + " sent " + x.q + ", received " + x.got).join(" · ") + " · ₹" + Math.round(bad.reduce((s, x) => s + (x.q - x.got) * x.mrp, 0)), "tr|" + t.id);
        else await doneKey(tx, "tr|" + t.id);
        return stkState(b, tx);
      }
      if (op === "out" || op === "in") {
        const r = get(f.pid), q = pcs(f.q), c = Number(r.count) || 0, reason = ADJ[op].indexOf(f.reason) >= 0 ? f.reason : err("Pick the reason.");
        if (!q) err("Type the pieces."); if (op === "out" && q > c) err("Only " + c + " in stock."); const note = String(f.note || "").trim().slice(0, 200);
        if (reason === "Other" && !note) err("Write the reason.");
        let text = reason;
        if (reason === "Sold to staff") { const st = String(f.staff || "").trim().slice(0, 60); if (!st) err("Pick the staff."); const amt = Math.max(0, N(f.amount)); if (!amt) err("Type the amount."); const pay = PAYS.indexOf(f.pay) >= 0 ? f.pay : err("Pick how it was paid.");
          text += " · " + st + " · ₹" + amt + " · " + pay; }
        if (note) text += " · " + note;
        await put(r, op === "out" ? c - q : c + q, op === "out" ? -q : q, op, text);
        await alert(tx, b, "stockadj", b + (op === "out" ? " took out " : " put back ") + q + " × " + r.product + ": " + text);
        return stkState(b, tx);
      }
      if (op === "writeoff") {
        const r = get(f.pid), q = pcs(f.q), c = Number(r.count) || 0, reason = WO.indexOf(f.reason) >= 0 ? f.reason : err("Pick the reason.");
        if (!q) err("Type the pieces."); if (q > c) err("Only " + c + " in stock."); if (!f.photo) err("Add a photo of the product.");
        await put(r, c - q, -q, "writeoff", reason);
        const id = uid(); await tx`insert into app_writeoffs (id, ts, date, branch, pid, product, qty, mrp, reason, photo, status, by) values (${id}, ${stamp()}, ${istDay()}, ${b}, ${r.pid}, ${r.product}, ${q}, ${Number(r.mrp) || 0}, ${reason}, ${String(f.photo)}, 'pending', ${by})`;
        await alert(tx, b, "writeoff", b + " wrote off " + q + " × " + r.product + " (" + reason + ", ₹" + Math.round(q * (Number(r.mrp) || 0)) + ") · accept or reject", "wo|" + id);
        return stkState(b, tx);
      }
      err("Unknown change.");
    });
  },
  /* the admin and the owner: everything for the stock reports */
  async appStockReport(tok, ym) {
    const u = await who(tok); if (role(u) === "manager") err("No access."); ym = /^\d{4}-\d{2}$/.test(String(ym)) ? ym : istDay().slice(0, 7);
    const [pr, st, cn, pu, wo, tr, mv, adj] = await Promise.all([
      sql`select pid, brand, name, size, mrp, disp, ord from app_products where active order by ord`, stock(),
      sql`select id, ts, date, branch, pid, product, kind, expected, counted, diff, value, by, status, note, decided_by from app_counts where (left(date, 7) = ${ym} and diff <> 0) or status = 'open' order by id desc limit 600`,
      sql`select id, ts, date, branch, source, photos, items, status, by, decided_by, decided_ts, note from app_purchases where left(date, 7) = ${ym} or status = 'pending' order by seq desc limit 300`,
      sql`select id, ts, date, branch, pid, product, qty, mrp, reason, photo, status, by, decided_by from app_writeoffs where left(date, 7) = ${ym} or status = 'pending' order by seq desc limit 300`,
      sql`select id, ts, date, from_b, to_b, items, status, by, recv_by, recv_ts from app_transfers where left(date, 7) = ${ym} or status = 'transit' order by seq desc limit 300`,
      sql`select branch, coalesce(pid, '') as pid, product, kind, reason, sum(qty)::int as qty from app_moves where left(date, 7) = ${ym} group by branch, coalesce(pid, ''), product, kind, reason`,
      sql`select ts, date, branch, product, qty, kind, reason, by from app_moves where kind in ('out', 'in') and left(date, 7) = ${ym} order by id desc limit 300`]);
    const days = {}, need = [...new Set(cn.filter((x) => Number(x.diff) < 0).map((x) => x.branch + "|" + x.date))];
    if (need.length) { const rs = await sql`select branch, date, att from app_days where (branch || '|' || date) = any(${sql.array(need)})`;
      rs.forEach((r) => { const a = r.att || {}; days[r.branch + "|" + r.date] = Object.keys(a.att || {}).filter((n) => (a.att[n] || {}).st === "in").concat((a.extra || []).map((x) => x.n)); }); }
    const sales = {}; mv.forEach((m) => { const k = m.branch + "|" + (m.pid || m.product), s = sales[k] = sales[k] || { sold: 0, bought: 0, tin: 0, tout: 0, wo: 0, cnt: 0 };
      const kd = m.kind || (/^Sold|^New product/.test(m.reason || "") ? "sale" : /^Sale removed/.test(m.reason || "") ? "sale" : /^Received/.test(m.reason || "") ? "purchase" : "other"), q = Number(m.qty) || 0;
      if (kd === "sale") s.sold -= q; else if (kd === "purchase") s.bought += q; else if (kd === "out") s.out = (s.out || 0) - q; else if (kd === "in") s.back = (s.back || 0) + q; else if (kd === "transfer") { if (q > 0) s.tin += q; else s.tout -= q; } else if (kd === "writeoff") s.wo -= q; else if (kd === "count") s.cnt += q; });
    return { ym, products: pr.map((x) => Object.assign({}, x, { mrp: Number(x.mrp) || 0 })), stock: st, counts: cn.map((x) => Object.assign({}, x, { value: Number(x.value) || 0, who: days[x.branch + "|" + x.date] || [] })), purchases: pu, writeoffs: wo.map((x) => Object.assign({}, x, { mrp: Number(x.mrp) || 0 })), transfers: tr, moves: sales, adj };
  },
  /* the manager's own arrangement of the closing tables (kept per branch) */
  /* month report targets for a branch (service and product, per staff), typed by the manager or the admin */
  async appMonthTarget(tok, b, ym, T) {
    const u = await who(tok); can(u, b, true); if (!/^\d{4}-\d{2}$/.test(String(ym))) err("Pick the month."); T = T && typeof T === "object" ? T : {};
    const clean = {}; Object.keys(T).slice(0, 60).forEach((n) => { const x = T[n] || {}; clean[String(n).slice(0, 60)] = { s: Math.max(0, N(x.s)), p: Math.max(0, N(x.p)) }; });
    await setSetting(sql, "mtgt|" + b + "|" + ym, clean); return { ok: true, targets: clean };
  },
  /* month report cells the manager typed over (cell key -> text); an empty cell goes back to the app's number */
  async appMonthEdit(tok, b, ym, E) {
    const u = await who(tok); can(u, b, true); if (!/^\d{4}-\d{2}(-\d{2}_\d{4}-\d{2}-\d{2})?$/.test(String(ym))) err("Pick the dates."); E = E && typeof E === "object" ? E : {};
    const clean = {}; Object.keys(E).slice(0, 600).forEach((k) => { const v = String(E[k] == null ? "" : E[k]).trim().slice(0, 80); if (v !== "") clean[String(k).slice(0, 90)] = v; });
    await setSetting(sql, "medit|" + b + "|" + ym, clean); return { ok: true, edits: clean };
  },
  async appLayout(tok, b, L) { const u = await who(tok); can(u, b, true);
    if (L !== null && (typeof L !== "object" || Array.isArray(L) || JSON.stringify(L).length > 4000)) err("This layout could not be saved.");
    await setSetting(sql, "cloLayout|" + b, L); return { ok: true }; },
  /* column widths the manager dragged in the report and closing tables (kept per branch) */
  async appColW(tok, b, W) { const u = await who(tok); can(u, b, true);
    if (W !== null && (typeof W !== "object" || Array.isArray(W) || JSON.stringify(W).length > 4000)) err("These widths could not be saved.");
    await setSetting(sql, "colW|" + b, W); return { ok: true }; },
  async appMoves(tok, b) { const u = await who(tok); can(u, b, false); return sql`select ts, date, branch, product, qty, reason, by from app_moves where branch = ${b} order by id desc limit 60`; },
  async appMonthApi(tok, b, ym) { const u = await who(tok); can(u, b, false); return monthSums(await sums(ym, b), b, ym, false); },
  async appAlerts(tok) { const u = await who(tok); if (role(u) === "manager") err("No access."); return alerts(150); },
  async appPhoto(tok, b, d, op, x) {
    const u = await who(tok); can(u, b, op !== "list");
    if (op === "list") { const want = Array.isArray(x) ? x.map(String) : null, out = {};
      (want ? await sql`select id, data from app_photos where branch = ${b} and date = ${d} and id = any(${sql.array(want)})` : await sql`select id, data from app_photos where branch = ${b} and date = ${d}`).forEach((r) => { out[r.id] = r.data; });
      return out; }
    if (op === "add") { const s = String(x || ""); if (!/^data:image\/(jpeg|png|webp);base64,/.test(s) || s.length > 1500000) err("This photo could not be saved.");
      const id = uid(); await sql`insert into app_photos (id, branch, date, data, ts, by) values (${id}, ${b}, ${d}, ${s}, ${stamp()}, ${u.name || u.id})`; return { id }; }
    if (op === "remove") { await sql`delete from app_photos where id = ${String(x)} and branch = ${b}`; return { ok: true }; }
    err("Unknown change.");
  },
  async appTell(tok, b, type, f) {
    const u = await who(tok); can(u, b, true); f = f || {};
    if (type === "opening") await alert(sql, b, "opening", b + " changed the " + f.date + " opening cash" + (f.from !== "" && f.from != null ? " from ₹" + f.from : "") + " to ₹" + f.to, "open|" + b + "|" + f.date);
    else if (type === "noatt") await alert(sql, b, "noatt", b + ": the " + f.date + " report was started before attendance", "noatt|" + b + "|" + f.date);
    else if (type === "gross") await alert(sql, b, "gross", b + " changed the " + f.date + " closing gross from ₹" + N(f.from) + " (the report) to ₹" + N(f.to), "gross|" + b + "|" + f.date);
    else err("Unknown.");
    return { ok: true };
  },
  /* staff photos (kept out of the staff list so it stays small); ids = the ones the app has not got yet */
  async appStaffPics(tok, ids) {
    await who(tok); const want = (Array.isArray(ids) ? ids : []).map(String).slice(0, 200); if (!want.length) return {};
    const out = {}; (await sql`select id, pic, pv from app_staff where id = any(${sql.array(want)}) and pic is not null`).forEach((r) => { out[r.id] = { v: Number(r.pv) || 0, d: r.pic }; }); return out;
  },
  /* close the day: everything for the day must be in */
  async appCloseDay(tok, b, d, f) {
    const u = await who(tok); can(u, b, true); f = f || {};
    return lock(b + "|" + d, async (tx) => {
      const day = await getDay(b, d, tx), clo = day.clo || {}, att = day.att || {}, miss = [];
      if (!att.attDone) miss.push("attendance");
      { const lt = Object.keys(att.att || {}).filter((n) => (att.att[n] || {}).later && !(att.att[n] || {}).st); if (lt.length) miss.push("attendance for " + lt.join(", ")); }
      const ppl = Object.keys(att.att || {}).filter((n) => (att.att[n] || {}).st === "in").concat((att.extra || []).map((x) => x.n));
      const noOut = ppl.filter((n) => { const x = (att.att || {})[n] || ((att.extra || []).find((y) => y.n === n) || {}); return !x.out; }); if (noOut.length) miss.push("out time for " + noOut.join(", "));
      if (String(att.ebEnd || "").trim() === "") miss.push("EB closing reading");
      if (["sent", "approved"].indexOf(clo.status) < 0) miss.push("closing report");
      if (d === istDay()) { const sm = await stkSummary(b, tx); if (sm.opening && !sm.daily && sm.picks.length) miss.push("stock check"); }
      if (miss.length) err("Before closing the day, finish: " + miss.join(" · "));
      clo.closedAt = istTime() + (d !== istDay() ? ", next day" : ""); clo.closedBy = u.name || u.id; clo._v = (clo._v || 0) + 1;
      await putPart(tx, b, d, "clo", clo, u.name || u.id);
      await alert(tx, b, "dayclose", b + " closed the day · " + dNice(d) + " · " + clo.closedAt, "dc|" + b + "|" + d);
      return { ok: true, closedAt: clo.closedAt, _v: clo._v };
    });
  },
  /* product needs: a branch asks, the other branches answer available (how many) or not available */
  async appReq(tok, op, f) {
    const u = await who(tok), r = role(u); f = f || {};
    if (op === "list") return reqList();
    if (r === "owner") err("The owner app is view only.");
    const b = r === "manager" ? u.branch : String(f.b || ""); if (BR.indexOf(b) < 0) err("Pick the branch.");
    if (op === "add") {
      const p = String(f.product || "").trim().slice(0, 80), qn = Math.max(1, Math.round(N(f.qty) || 1)); if (!p) err("Write the product.");
      await sql`insert into app_reqs (id, branch, ts, by, product, qty, note) values (${uid()}, ${b}, ${stamp()}, ${u.name || u.id}, ${p}, ${qn}, ${String(f.note || "").trim().slice(0, 200)})`;
      await alert(sql, b, "req", b + " needs " + qn + " × " + p + (f.note ? " · " + String(f.note).trim() : ""));
      return reqList();
    }
    return lock("req|" + String(f.id || ""), async (tx) => {
      const x = (await tx`select * from app_reqs where id = ${String(f.id || "")}`)[0]; if (!x) err("Not found.");
      if (op === "reply") {
        if (x.branch === b) err("This is your own request."); if (x.status !== "open") err("This request is closed.");
        const rep = x.replies || {}, av = !!f.avail, qn = av ? Math.max(1, Math.round(N(f.qty) || 1)) : 0;
        rep[b] = { a: av, q: qn, by: u.name || u.id, ts: stamp() };
        await tx`update app_reqs set replies = ${J(rep)} where id = ${x.id}`;
        await alert(tx, b, "req", b + (av ? " has " + qn + " × " + x.product : " does not have " + x.product) + " (" + x.branch + " asked for " + x.qty + ")", "rq|" + x.id + "|" + b);
        if (av) await note(tx, x.branch, "stock", b + " has " + x.product, qn + " available · answered by " + (u.name || b), u.name || "", "rqn|" + x.id + "|" + b);
        const others = BR.filter((y) => y !== x.branch);
        if (others.every((y) => rep[y]) && others.every((y) => !rep[y].a)) {
          await alert(tx, x.branch, "reqnone", "No branch has " + x.product + " · " + x.branch + " needs " + x.qty, "rqx|" + x.id);
          await note(tx, x.branch, "stock", "No branch has " + x.product, "All branches answered not available. The owner has been told.", "", "rqx|" + x.id); }
      } else if (op === "close") {
        if (r === "manager" && x.branch !== b) err("Only the branch that asked can close it.");
        await tx`update app_reqs set status = 'closed', closed_at = now() where id = ${x.id}`;
      } else err("Unknown change.");
      return reqList(tx);
    });
  },
  /* assets and the weekly check (count + photos) */
  async appAssets(tok, b, op, f) {
    const u = await who(tok); can(u, b, op !== "list"); f = f || {}; const wk = weekOf(istDay());
    const list = async (q = sql) => { const [a, c] = await Promise.all([q`select id, no, name, qty from app_assets where branch = ${b} and status = 'active' order by ord`, q`select week, ts, by, items, photos from app_asset_checks where branch = ${b} order by week desc limit 6`]);
      return { assets: a.map((x) => Object.assign({}, x, { qty: Number(x.qty) || 0 })), checks: c, week: wk }; };
    if (op === "list") return list();
    return lock("asset|" + b, async (tx) => {
      if (op === "add") { const n = String(f.name || "").trim().slice(0, 80); if (!n) err("Write the asset name.");
        await tx`insert into app_assets (id, branch, no, name, qty, added_by, ts) values (${uid()}, ${b}, ${String(f.no || "").trim().slice(0, 30)}, ${n}, ${Math.max(0, Math.round(N(f.qty)))}, ${u.name || u.id}, ${stamp()})`;
        if (role(u) === "manager") await alert(tx, b, "asset", b + " added an asset: " + n + (f.no ? " (" + f.no + ")" : "") + " · " + Math.max(0, Math.round(N(f.qty)))); }
      else if (op === "edit") { const x = (await tx`select * from app_assets where id = ${String(f.id || "")} and branch = ${b}`)[0]; if (!x) err("Not found.");
        await tx`update app_assets set no = ${String(f.no == null ? x.no : f.no).trim().slice(0, 30)}, name = ${String(f.name || x.name).trim().slice(0, 80)} where id = ${x.id}`; }
      else if (op === "remove") { const x = (await tx`select * from app_assets where id = ${String(f.id || "")} and branch = ${b}`)[0]; if (!x) err("Not found."); if (!String(f.reason || "").trim()) err("Write the reason.");
        await tx`update app_assets set status = 'removed' where id = ${x.id}`; await alert(tx, b, "asset", b + " removed an asset: " + x.name + " · " + String(f.reason).trim()); }
      else if (op === "check") {
        const items = (Array.isArray(f.items) ? f.items : []).slice(0, 300).map((x) => ({ id: String(x.id), qty: Math.max(0, Math.round(N(x.qty))), was: Math.round(N(x.was)), note: String(x.note || "").slice(0, 120) }));
        const photos = (Array.isArray(f.photos) ? f.photos : []).map(String).slice(0, 30);
        if (!items.length) err("Count the assets first.");
        for (const x of items) await tx`update app_assets set qty = ${x.qty} where id = ${x.id} and branch = ${b}`;
        await tx`insert into app_asset_checks (id, branch, week, ts, by, items, photos) values (${uid()}, ${b}, ${wk}, ${stamp()}, ${u.name || u.id}, ${J(items)}, ${J(photos)}) on conflict (branch, week) do update set ts = excluded.ts, by = excluded.by, items = excluded.items, photos = excluded.photos, at = now()`;
        const diff = items.filter((x) => x.qty !== x.was).length;
        await alert(tx, b, "asset", b + " finished the weekly asset check" + (diff ? " · " + diff + " count" + (diff > 1 ? "s" : "") + " changed" : " · all as before"), "ac|" + b + "|" + wk); }
      else err("Unknown change.");
      return list(tx);
    });
  },
  /* admin + owner: everything for all four branches (the people list comes from Google separately) */
  async appAll(tok, ym) {
    const u = await who(tok), r = role(u); if (r === "manager") err("No access.");
    if (!(await ready())) { if (r !== "controller") err("NOT_READY"); await API.appImport(tok); }
    const today = istDay(), yday = ydayOf(); ym = ym || today.slice(0, 7);
    const [s, st, sk, sm, dd, all] = await Promise.all([settings(), staff(), stock(), sums(ym), sql`select branch, date, att, rep, clo from app_days where date in (${today}, ${yday})`, alerts(600)]);
    const out = { me: meOf(u), today, yday, now: istTime(), ym, branches: BR, settings: s, staff: st, stock: sk, month: {}, days: {}, review: [] };
    BR.forEach((b) => { out.month[b] = monthSums(sm, b, ym, true); });
    dd.forEach((x) => { out.days[x.branch + "|" + x.date] = { att: x.att, rep: x.rep, clo: x.clo }; });
    sm.forEach((x) => { if (x.status === "sent" || x.status === "changed") out.review.push({ b: x.branch, date: x.date, status: x.status, sentAt: x.sentAt || "", issues: x.issues || [], closed: x.closed || "" }); });
    out.review.sort((p, q) => p.date < q.date ? -1 : 1);
    const al = all.filter((a) => !a.done);
    out.alerts = (r === "controller" ? al : al.filter((a) => a.type === "opening" || a.type === "closing" || a.type === "skip" || a.type === "reqnone")).slice(0, 120).map((a) => ({ id: a.id, ts: a.ts, b: a.branch, type: a.type, text: a.text, key: a.key }));
    if (r === "controller") { out.noatt = {}; all.forEach((a) => { const k = String(a.key || ""); if (k.indexOf("noatt|") === 0 && String(k.split("|")[2]).slice(0, 7) === ym) out.noatt[a.branch] = (out.noatt[a.branch] || 0) + 1; }); }
    return out;
  },
  /* admin: preview / approve (Google writes the P&L book) / send back / clear a reminder */
  /* admin: check the P&L book of a branch against the app, day by day, and its staff list against the app's staff */
  async appBookCheck(tok, b) {
    ctrl(await who(tok)); if (BR.indexOf(b) < 0) err("Pick the branch.");
    let D = await gas("getBook", [tok, BR.indexOf(b)]); if (typeof D === "string") D = JSON.parse(D);
    const mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], mm = String(D.month || "").split(" "), mi = mons.indexOf(mm[0]);
    const ym = mi >= 0 ? mm[1] + "-" + String(mi + 1).padStart(2, "0") : istDay().slice(0, 7), today = istDay();
    const bk = {}; (D.days || []).forEach((x) => { const raw = x.raw || []; bk[x.d] = { filled: raw.some((v) => v !== null && v !== ""), net: N(raw[1]), card: N(raw[2]), upi: N(raw[3]), den: N(raw[4]), out: 0, inn: 0, prod: 0, offs: [], sales: {} }; });
    (D.cash || []).forEach((c) => { const o = bk[c.d]; if (o) { o.out += N(c.out); o.inn += N(c.inn); } });
    (D.prods || []).forEach((p) => { const o = bk[p.d]; if (o) o.prod += N(p.qty) * N(p.price); });
    (D.att || []).forEach((a) => { const o = bk[a.d]; if (o && a.staff && a.type) o.offs.push(String(a.staff).trim() + "|" + String(a.type).trim().toUpperCase()); });
    const bookNames = new Set((D.staffSales || []).map((x) => String(x.name).trim().toLowerCase()));
    (D.staffSales || []).forEach((x) => (x.days || []).forEach((v, j) => { const o = bk[j + 1]; if (o && (N(v) || N((x.bills || [])[j]))) o.sales[String(x.name).trim().toLowerCase()] = { n: x.name, s: N(v), b: N((x.bills || [])[j]) }; }));
    const rows = await sql`select date, att, rep, clo from app_days where branch = ${b} and date like ${ym + "%"} order by date`;
    const r2 = (v) => Math.round(v * 100) / 100, inr = (v) => "₹" + Math.round(v).toLocaleString("en-IN"), days = [];
    const exA = {}; monthSums(await sums(ym, b), b, ym, true).forEach((x) => { if (x.ex !== null && x.ex !== undefined) exA[Number(String(x.date).slice(8, 10))] = x.ex; });
    const bkD = {}; (D.days || []).forEach((x) => { bkD[x.d] = x; });
    const o1 = await bookOpen1(b, ym), nb1 = (D.notesCash || []).filter((x) => DEN.indexOf(N(x.note)) >= 0).reduce((t, x) => t + N(x.amt), 0);
    const spBad = (D.cash || []).filter((c) => { const sp = String(c.sp || "").trim(); return sp && !/^\d+\s*month|^last month/i.test(sp); }).map((c) => c.d);
    rows.forEach((row) => { const dn = Number(String(row.date).slice(8, 10)), day = { att: row.att, rep: row.rep, clo: row.clo }, st = (row.clo || {}).status || "open", e = bookExpect(day), k = bk[dn] || { filled: false };
      const any = e.net || e.out || e.inn || e.prod || e.hasAtt; if (!any && row.date >= today) return;
      const iss = [];
      if (!e.hasAtt) iss.push("No attendance marked in the app, so the book counts everyone as present.");
      if (st === "approved" || st === "changed") {
        if (!k.filled) iss.push("Not in the book.");
        else {
          [["net", "Net sales"], ["card", "Card"], ["upi", "UPI / G-Pay"], ["den", "Cash counted"], ["out", "Money paid out"], ["inn", "Money received"], ["prod", "Products sold"]].forEach(([f, l]) => { if (Math.abs(N(k[f]) - e[f]) > 1) iss.push(l + ": book " + inr(N(k[f])) + ", app " + inr(e[f])); });
          const ko = k.offs.slice().sort((p, q) => p.toLowerCase() < q.toLowerCase() ? -1 : 1).join(", "), eo = e.offs.join(", "); if (ko.toLowerCase() !== eo.toLowerCase()) iss.push("Week off / leave: book " + (ko || "none").replace(/\|/g, " ") + " · app " + (eo || "none").replace(/\|/g, " "));
          const bd0 = bkD[dn] || {}, t0 = totOf(row.clo); if (t0 > 0 && Math.abs(N(bd0.gross) - t0) > 1) iss.push("Total sales: book " + inr(N(bd0.gross)) + ", app " + inr(t0) + " (so the cash short / excess is wrong)");
          if (dn === 1 && o1 !== null && Math.abs(nb1 - o1) > 1) iss.push("Cash in the box on the 1st: book " + inr(nb1) + ", app " + inr(o1));
          if (exA[dn] !== undefined && bd0.diff !== null && bd0.diff !== undefined && Math.abs(N(bd0.diff) - exA[dn]) > 1) iss.push("Cash " + (exA[dn] < 0 ? "short" : "excess") + ": book " + (N(bd0.diff) < 0 ? "short " : "excess ") + inr(Math.abs(N(bd0.diff))) + ", app " + inr(Math.abs(exA[dn])));
          if (spBad.indexOf(dn) >= 0) iss.push("A staff name is in the book's \"Spread over\" column.");
          (((row.clo || {}).acc) || []).filter((a) => a && String(a.s || "").trim() && N(a.d)).forEach((a) => { const nm = String(a.s).trim().toLowerCase();
            if (!(D.cash || []).some((c) => c.d === dn && String(c.staff || "").trim().toLowerCase() === nm && Math.abs(N(c.out) - N(a.d)) < 1)) iss.push(a.s + "'s advance " + inr(N(a.d)) + " is not under " + a.s + " in the book."); });
          new Set(Object.keys(e.sales).concat(Object.keys(k.sales))).forEach((nk) => { const a = e.sales[nk], c = k.sales[nk], nm = (a || c).n;
            if (a && !bookNames.has(nk)) { iss.push(nm + " is not in the book's staff list, so " + inr(a.s) + " of sales is missing."); return; }
            if (!a || !c || Math.abs(a.s - c.s) > 1 || a.b !== c.b) iss.push(nm + ": book " + (c ? inr(c.s) + " / " + c.b + " bills" : "nothing") + ", app " + (a ? inr(a.s) + " / " + a.b + " bills" : "nothing")); });
        } }
      days.push({ d: row.date, st, ok: !iss.length, iss, net: r2(e.net), book: (row.clo || {}).book || "" }); });
    const app = (await staff()).filter((x) => x.branch === b), appL = new Set(app.map((x) => x.name.trim().toLowerCase()));
    const sold = {}; (D.staffSales || []).forEach((x) => { sold[String(x.name).trim().toLowerCase()] = (x.days || []).reduce((t, v) => t + N(v), 0) + (x.bills || []).reduce((t, v) => t + N(v), 0); });
    const salK = {}; (await sql`select name, salary from app_staff where status = 'active' and branch = ${b}`).forEach((x) => { salK[x.name.trim().toLowerCase()] = x.salary == null ? null : Number(x.salary); });
    const list = (D.staffRows || []).filter((x) => x.name).map((x) => ({ r: x.r, name: x.name, role: x.role, salary: x.salary, appSalary: salK[x.name.trim().toLowerCase()], inApp: appL.has(x.name.trim().toLowerCase()), sold: sold[x.name.trim().toLowerCase()] || 0 }));
    const missing = app.filter((x) => !list.some((y) => y.name.trim().toLowerCase() === x.name.trim().toLowerCase())).map((x) => ({ name: x.name, role: x.g === "O" ? "Manager" : x.g === "H" ? "Helper" : "Staff" }));
    return { month: D.month || "", days, list, missing, free: (D.staffRows || []).filter((x) => !x.name).length, at: Date.now() };
  },
  /* admin: base salaries live in the app (never sent to managers) */
  async appSalaries(tok) { const u0 = await who(tok); if (["controller", "owner"].indexOf(role(u0)) < 0) err("No access."); return (await sql`select id, branch, name, section, salary, added_at, added_by, note from app_staff where status = 'active' order by branch, ord`).map((x) => ({ id: x.id, branch: x.branch, name: x.name, g: x.section, salary: x.salary == null ? null : Number(x.salary), joined: x.added_by !== "set-up" && x.added_by !== "controller" && String(x.note || "").indexOf("new") === 0 && x.added_at ? new Date(new Date(x.added_at).getTime() + 19800000).toISOString().slice(0, 10) : "" })); },
  async appSetSalary(tok, id, v) { ctrl(await who(tok)); const n = String(v == null ? "" : v).trim() === "" ? null : Math.round(N(v)); if (n !== null && (n < 0 || n > 500000)) err("Check the salary.");
    const r = await sql`update app_staff set salary = ${n} where id = ${String(id)} and status = 'active' returning id`; if (!r.length) err("Staff not found."); return { ok: true }; },
  /* admin: make the book's staff list match the app — names, roles and base salaries */
  async appBookSync(tok, b) {
    ctrl(await who(tok)); if (BR.indexOf(b) < 0) err("Pick the branch.");
    let D = await gas("getBook", [tok, BR.indexOf(b)]); if (typeof D === "string") D = JSON.parse(D);
    const app = (await sql`select name, section, salary from app_staff where status = 'active' and branch = ${b} order by ord`).map((x) => ({ name: x.name, g: x.section, salary: x.salary == null ? null : Number(x.salary) }));
    const key = (n) => String(n || "").trim().toLowerCase(), appK = {}; app.forEach((x) => { appK[key(x.name)] = x; });
    const sold = {}; (D.staffSales || []).forEach((x) => { sold[key(x.name)] = (x.days || []).reduce((t, v) => t + N(v), 0) + (x.bills || []).reduce((t, v) => t + N(v), 0); });
    const rows = (D.staffRows || []).slice().sort((p, q) => p.r - q.r), ops = [], free = [], done = { removed: [], added: [], salary: [], kept: [] };
    rows.forEach((x) => { const k = key(x.name);
      if (!k) { free.push(x.r); return; }
      const a = appK[k];
      if (a) { a.inBook = 1; if (a.salary !== null && N(x.salary) !== a.salary) { ops.push({ s: "STAFF", r: x.r, c: 4, v: a.salary }); done.salary.push(a.name + " " + a.salary); }
        if (!String(x.role || "").trim() || (x.role === "Staff" && a.g === "O")) ops.push({ s: "STAFF", r: x.r, c: 3, v: a.g === "O" ? "Manager" : a.g === "H" ? "Helper" : "Staff" }); return; }
      if (!sold[k]) { [2, 3, 4, 7, 8].forEach((c) => ops.push({ s: "STAFF", r: x.r, c, v: "" })); free.push(x.r); done.removed.push(x.name); return; }
      if (N(x.salary)) ops.push({ s: "STAFF", r: x.r, c: 4, v: "" }); done.kept.push(x.name); });
    free.sort((p, q) => p - q);
    app.filter((a) => !a.inBook).forEach((a) => { const r = free.shift(); if (!r) { done.full = 1; return; }
      ops.push({ s: "STAFF", r, c: 2, v: a.name }, { s: "STAFF", r, c: 3, v: a.g === "O" ? "Manager" : a.g === "H" ? "Helper" : "Staff" }); if (a.salary !== null) ops.push({ s: "STAFF", r, c: 4, v: a.salary }); done.added.push(a.name); });
    const cops = await bookCashOps(b, D); done.cash = cops.length; ops.push(...cops);
    if (ops.length) { await gas("save", [tok, BR.indexOf(b), ops, "Staff list, salaries and cash from the app"]); delete RETAIL[b]; }
    done.noSalary = app.filter((a) => a.salary === null).map((a) => a.name);
    return done;
  },
  /* admin: take a name off the book's staff list, or add an app staff member to it */
  async appBookStaff(tok, b, op, f) {
    ctrl(await who(tok)); if (BR.indexOf(b) < 0) err("Pick the branch."); f = f || {};
    let D = await gas("getBook", [tok, BR.indexOf(b)]); if (typeof D === "string") D = JSON.parse(D);
    const rows = D.staffRows || []; let ops;
    if (op === "remove") { const x = rows.find((y) => y.r === Number(f.r)); if (!x || !x.name) err("Not found in the book."); if (String(x.name).trim() !== String(f.name || "").trim()) err("The book changed. Check again.");
      ops = [2, 3, 4, 7, 8].map((c) => ({ s: "STAFF", r: x.r, c, v: "" })); }
    else if (op === "add") { const n = String(f.name || "").trim(); if (!n) err("No name."); if (rows.some((y) => String(y.name).trim().toLowerCase() === n.toLowerCase())) err(n + " is already in the book.");
      const x = rows.find((y) => !y.name); if (!x) err("The book's staff list is full.");
      ops = [{ s: "STAFF", r: x.r, c: 2, v: n }, { s: "STAFF", r: x.r, c: 3, v: f.role || "Staff" }]; }
    else err("Unknown.");
    await gas("save", [tok, BR.indexOf(b), ops, (op === "remove" ? "Removed " : "Added ") + (f.name || "") + " (staff list)"]); delete RETAIL[b];
    return { ok: true };
  },
  async appReview(tok, b, d, act, f) {
    const u = ctrl(await who(tok)); f = f || {}; if (BR.indexOf(b) < 0) err("Pick the branch.");
    if (act === "status") return { day: await getDay(b, d) };
    if (act === "preview") {
      const [day, s] = await Promise.all([getDay(b, d), settings()]); let cats = Array.isArray(s.bookCats) ? s.bookCats : [];
      const refresh = gas("appBookPreview", [tok, b, d, day, s, f.fix || {}]).then(async (r) => { if (r && Array.isArray(r.cats) && r.cats.length && JSON.stringify(r.cats) !== JSON.stringify(cats)) await setSetting(sql, "bookCats", r.cats); return r; });
      if (!cats.length) { const r = await refresh; cats = r.cats || []; return { day, lines: r.lines, cats, credit: Object.keys(CREDIT).filter((k) => k !== "Sitting (chair rent)") }; }
      refresh.catch(() => {}); try { EdgeRuntime.waitUntil(refresh.catch(() => {})); } catch (e) {}
      return { day, lines: bookLines(day, s.catRules || {}, cats, f.fix || {}, s.gst), cats, credit: Object.keys(CREDIT).filter((k) => k !== "Sitting (chair rent)") };
    }
    if (act === "approve" || act === "bookwrite") {
      /* fast: the day is approved here at once; the P&L book is written by Google in the background (it takes 10-20 s) */
      const s = await settings(), fix = f.fix || {};
      const rules = Object.assign({}, s.catRules || {}); Object.keys(fix).forEach((k) => { const t = k.split("|").slice(1).join("|"); if (t) rules[t] = fix[k]; });
      await lock(b + "|" + d, async (tx) => {
        if (Object.keys(fix).length) await setSetting(tx, "catRules", rules);
        const clo = (await getDay(b, d, tx)).clo || {};
        if (act === "approve") { const at = (await getDay(b, d, tx)).att || {}; if (!Object.keys(at.att || {}).length) err("Attendance is not marked for " + dNice(d) + ". Ask the manager to mark it, then approve.");
          clo.status = "approved"; clo.approvedAt = istTime(); clo.note = ""; }
        else if (clo.status !== "approved") err("Approve the day first.");
        clo.book = "writing"; clo.bookMsg = ""; clo._v = (clo._v || 0) + 1;
        await putPart(tx, b, d, "clo", clo, u.name);
        if (act === "approve") { await doneKey(tx, "clo|" + b + "|" + d); await note(tx, b, "ok", "Closing approved · " + dNice(d), "", u.name, "clo|" + b + "|" + d); await log(tx, u, "", b, d, "approved", ""); }
      });
      const job = bookJob(tok, u, b, d, fix, true);
      try { EdgeRuntime.waitUntil(job); } catch (e) { await job; }
      return { ok: true, bg: true, day: await getDay(b, d) };
    }
    if (act === "back" || act === "waive") {
      if (act === "back" && !String(f.note || "").trim()) err("Write what to fix.");
      await lock(b + "|" + d, async (tx) => {
        const clo = (await getDay(b, d, tx)).clo || {};
        if (act === "back") { clo.status = "back"; clo.note = String(f.note).trim(); } else clo.waived = true;
        clo._v = (clo._v || 0) + 1; await putPart(tx, b, d, "clo", clo, u.name);
        await doneKey(tx, (act === "back" ? "clo|" : "ycl|") + b + "|" + d);
        if (act === "back") { await log(tx, u, "", b, d, "sent back", clo.note); await note(tx, b, "back", "Closing sent back · " + dNice(d), clo.note, u.name, "clo|" + b + "|" + d); }
        else await note(tx, b, "info", "Reminder removed · " + dNice(d), "You don't need to send the " + dNice(d) + " closing.", u.name, "ycl|" + b + "|" + d);
      });
      return { ok: true, day: await getDay(b, d) };
    }
    err("Unknown.");
  },
  /* inbox. Managers: list / read / peek. Admin: send / sent / del */
  async appInbox(tok, op, x) {
    const u = await who(tok), r = role(u); x = x || {};
    const ver = async () => { const v = (await sql`select value from app_settings where key = 'appVer'`)[0]; return v ? v.value : { v: 0 }; };
    if (r === "manager") {
      const b = u.branch, rk = "inboxRead|" + u.id;
      if (op === "peek") { const [m, v] = await Promise.all([sql`select coalesce(max(seq), 0) as m from app_inbox where branch = ${b} or branch = '*'`, ver()]); return { last: Number(m[0].m), ver: v }; }
      if (op === "list") {
        const [rows, rd, v] = await Promise.all([sql`select seq, id, ts, kind, title, body, by from app_inbox where branch = ${b} or branch = '*' order by seq desc limit 80`, sql`select value from app_settings where key = ${rk}`, ver()]);
        return { items: rows.map((y) => Object.assign({}, y, { seq: Number(y.seq) })), read: rd.length ? Number(rd[0].value.seq) || 0 : 0, ver: v };
      }
      if (op === "read") { await setSetting(sql, rk, { seq: Number(x.seq) || 0, name: u.name || "", branch: b, at: stamp() }); return { ok: true }; }
      err("Only the admin can do this.");
    }
    ctrl(u);
    if (op === "send") {
      const text = String(x.text || "").trim(); if (!text) err("Type the message."); const to = x.to === "*" ? ["*"] : (Array.isArray(x.to) ? x.to : []).filter((b) => BR.indexOf(b) >= 0);
      if (!to.length) err("Pick the branch."); const kind = x.important ? "flag" : "msg", title = String(x.title || "").trim() || "Message from " + (u.name || "the admin");
      for (const b of to) await note(sql, b, kind, title, text, u.name || "Admin");
      return { ok: true };
    }
    if (op === "sent") {
      const [rows, rd] = await Promise.all([sql`select seq, id, ts, branch, kind, title, body, by from app_inbox order by seq desc limit 60`, sql`select key, value from app_settings where key like 'inboxRead|%'`]);
      return { items: rows.map((y) => Object.assign({}, y, { seq: Number(y.seq) })), readers: rd.map((y) => ({ name: y.value.name || "", branch: y.value.branch || "", seq: Number(y.value.seq) || 0, at: y.value.at || "" })) };
    }
    if (op === "del") { await sql`delete from app_inbox where id = ${String(x.id || "")}`; return { ok: true }; }
    err("Unknown.");
  },
  async appAlertDone(tok, id) { ctrl(await who(tok)); await sql`update app_alerts set done = true where id = ${String(id)}`; return { ok: true }; },
  async appSetting(tok, k, v) {
    ctrl(await who(tok)); const ok = ["slots", "gst", "woPer", "woMax", "remindMin", "lateMin", "closingAlert", "catRules", "mcRate", "strictAtt", "pastOpen", "payRules"]; if (ok.indexOf(k) < 0) err("Unknown setting.");
    if (k === "pastOpen") { const o = v || {}, op = {}; Object.keys(o.open || {}).forEach((b) => { if (BR.indexOf(b) >= 0) op[b] = (o.open[b] || []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(-40); }); v = { auto: o.auto !== false, open: op }; }
    if (k === "slots" && (!Array.isArray(v) || v.length !== 4 || v.some((t) => !/^\d{2}:\d{2}$/.test(t)))) err("Four times like 12:00.");
    await setSetting(sql, k, v); return settings();
  },
  /* live view: which page every open app is on */
  async appBeat(tok, info) {
    const u = await who(tok); info = info || {};
    const o = { id: u.id, name: u.name || u.phone, role: role(u), branch: u.branch || "", page: String(info.page || ""), sub: String(info.sub || "").slice(0, 80), at: Date.now(), t: istTime() };
    const prev = (await sql`select data, cmd, cmd_at from app_beats where id = ${u.id}`)[0];
    await sql`insert into app_beats (id, data, at) values (${u.id}, ${J(o)}, now()) on conflict (id) do update set data = excluded.data, at = now()`;
    const pd = prev && prev.data || {};
    if (o.role === "owner" && (pd.page !== o.page || pd.sub !== o.sub)) await log(sql, u, "", o.sub || "", istDay(), "owner opened", o.page);
    if (prev && prev.cmd && prev.cmd_at && Date.now() - new Date(prev.cmd_at).getTime() < 6e5) { await sql`update app_beats set cmd = null where id = ${u.id}`; return { cmd: prev.cmd }; }
    return { ok: true };
  },
  async appWatch(tok) {
    ctrl(await who(tok));
    const [bt, lg] = await Promise.all([sql`select data from app_beats where at > now() - interval '15 minutes'`, sql`select ts, who, detail, branch from app_log where what = 'owner opened' order by id desc limit 40`]);
    return { beats: bt.map((r) => r.data).filter((b) => b && b.role !== "controller"), ownerLog: lg.map((r) => ({ ts: r.ts, who: r.who, page: r.detail, sub: r.branch })), now: Date.now() };
  },
  async appSend(tok, id, page) { ctrl(await who(tok)); await sql`insert into app_beats (id, cmd, cmd_at) values (${String(id)}, ${String(page || "").slice(0, 30)}, now()) on conflict (id) do update set cmd = excluded.cmd, cmd_at = now()`; return { ok: true }; },
  /* one-time copy of the Google sheet data (pulled from Google with the admin's login, on the admin's first open) */
  async appImport(tok) {
    ctrl(await who(tok));
    if (await ready()) return { already: true };
    const data = await gas("appExportRows", [tok]) || {};
    const T = (v) => v === true || String(v).toUpperCase() === "TRUE", S = (v) => v == null ? "" : String(v), P = (s) => { try { return s ? (typeof s === "string" ? JSON.parse(s) : s) : null; } catch (e) { return null; } };
    const n = { staff: 0, stock: 0, settings: 0, days: 0, alerts: 0, moves: 0, photos: 0 };
    for (const s of data.staff || []) { if (!s.id || !s.name) continue; n.staff++;
      await sql`insert into app_staff (id, branch, name, section, target, status, added_by, added_at, note) values (${S(s.id)}, ${S(s.branch)}, ${S(s.name)}, ${S(s.section)}, ${s.target === "" || s.target == null ? null : N(s.target)}, ${S(s.status) || "active"}, ${S(s.added_by)}, ${S(s.added_at)}, ${S(s.note)}) on conflict (id) do nothing`; }
    for (const s of data.stock || []) { if (!s.product) continue; n.stock++;
      await sql`insert into app_stock (branch, product, mrp, count, locked, updated) values (${S(s.branch)}, ${S(s.product)}, ${N(s.mrp)}, ${Math.round(N(s.count))}, ${T(s.locked)}, ${S(s.updated)}) on conflict (branch, product) do update set mrp = excluded.mrp, count = excluded.count, locked = excluded.locked`; }
    for (const s of data.settings || []) { if (!s.key) continue; n.settings++; let v = s.value; try { v = JSON.parse(s.value); } catch (e) {} await setSetting(sql, S(s.key), v); }
    for (const d of data.days || []) { if (!d.branch || !d.date) continue; n.days++; const a = P(d.att), r = P(d.rep), c = P(d.clo);
      await sql`insert into app_days (branch, date, att, rep, clo, sum, by) values (${S(d.branch)}, ${S(d.date).replace(/^'/, "")}, ${J(a)}, ${J(r)}, ${J(c)}, ${J(daySum(a, r, c))}, ${S(d.by)}) on conflict (branch, date) do nothing`; }
    for (const x of (data.alerts || []).slice().reverse()) { if (!x.id) continue; n.alerts++;
      await sql`insert into app_alerts (id, ts, branch, type, text, key, done) values (${S(x.id)}, ${S(x.ts)}, ${S(x.branch)}, ${S(x.type)}, ${S(x.text)}, ${S(x.key)}, ${T(x.done)}) on conflict do nothing`; }
    for (const x of (data.moves || []).slice().reverse()) { n.moves++;
      await sql`insert into app_moves (ts, date, branch, product, qty, reason, by) values (${S(x.ts)}, ${S(x.date)}, ${S(x.branch)}, ${S(x.product)}, ${Math.round(N(x.qty))}, ${S(x.reason)}, ${S(x.by)})`; }
    const ph = {}; (data.photos || []).forEach((x) => { (ph[x.id] = ph[x.id] || { x, parts: [] }).parts.push(x); });
    for (const id of Object.keys(ph)) { const x = ph[id].x, s = ph[id].parts.sort((p, q) => N(p.part) - N(q.part)).map((p) => S(p.data)).join(""); n.photos++;
      await sql`insert into app_photos (id, branch, date, data, ts, by) values (${S(id)}, ${S(x.branch)}, ${S(x.date).replace(/^'/, "")}, ${s}, ${S(x.ts)}, ${S(x.by)}) on conflict (id) do nothing`; }
    await sql`insert into app_meta (key, value) values ('imported', ${new Date().toISOString()}) on conflict (key) do update set value = excluded.value`;
    READY = true; try { await gas("appMarkMoved", [tok]); } catch (e) { console.error("mark moved", e); }
    return n;
  },
  /* reminders: run every 10 minutes by the database clock */
  async appTick() {
    const s = await settings(), today = istDay(), yday = ydayOf(), late = Number(s.lateMin) || 30, toMin = (t) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + m; }, nowM = toMin(istHM());
    for (const b of BR) {
      const d = await getDay(b, today), snaps = (d.rep || {}).snaps || {}, started = !!(d.att && d.att.attDone);
      if (started) for (let i = 0; i < (s.slots || []).length; i++) { const t = s.slots[i], key = ["s12", "s2", "s5", "s7"][i];
        if (!snaps[key] && !((d.rep || {}).skip || {})[key] && nowM >= toMin(t) + late && nowM < toMin(t) + late + 120) await alert(sql, b, "late", b + ": the " + t + " report is " + late + " minutes late", "late|" + b + "|" + today + "|" + key); }
      if (nowM >= toMin(s.closingAlert || "11:00")) { const yd = await getDay(b, yday), c = yd.clo;
        if ((yd.att || yd.rep || c) && (!c || ["open", "back", "changed"].indexOf(c.status) >= 0) && !(c && c.waived)) await alert(sql, b, "ycl", b + ": the " + yday + " closing is not sent yet", "ycl|" + b + "|" + yday); }
    }
    await sql`delete from app_alerts where seq < (select coalesce(min(seq), 0) from (select seq from app_alerts order by seq desc limit 600) t)`;
    await sql`delete from app_inbox where at < now() - interval '90 days'`;
    await sql`delete from app_sessions where checked < now() - interval '40 days'`;
    return { ok: true };
  }
};

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json" };
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let out;
  try {
    const q = JSON.parse(await req.text() || "{}");
    if (q.fn === "appDevice" || q.fn === "appSeen") { const a = Array.isArray(q.args) ? q.args.slice(0, 3) : []; while (a.length < 3) a.push(""); a.push(String((req.headers && req.headers.get && (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip"))) || "").split(",")[0].trim()); q.args = a; }
    if (!Object.prototype.hasOwnProperty.call(API, q.fn)) throw new Error("Unknown call");
    if (OPEN.indexOf(q.fn) < 0 && !(await ready())) throw new Error("NOT_READY");
    out = { result: await API[q.fn].apply(null, q.args || []) };
  } catch (e) { out = { error: String(e && e.message || e) }; if (!/^(SESSION|DEVICE|NOT_READY|Unknown|Only|This|Pick|Write|No |You |Too|Product|Pieces|Already|Not found|Four|The |Before|Count|These)/.test(out.error)) console.error(e); }
  out.t = Date.now(); /* the server clock: the app uses it instead of the phone clock */
  return new Response(JSON.stringify(out), { headers: CORS });
});
