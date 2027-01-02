"use strict";
/* Colecta — gestión de donantes y donativos para entidades en España.
   Modo demo: cuentas y datos locales en el navegador.
   Modo Supabase: al pegar claves en config.js, Auth + tablas con RLS. */
const CFG = (typeof window !== "undefined" && window.COLECTA_CONFIG) || {};
const SUPA = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);
const METHODS = ["Bizum", "Transferencia", "Efectivo", "Tarjeta", "Domiciliación", "Otro"];
const eur = n => (Math.round((+n || 0) * 100) / 100).toLocaleString("es-ES", { style: "currency", currency: "EUR" });
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- Funciones puras (verificables en Node) ---------- */
function deduction(amount, recurrent, baseLiquidable) {
  amount = Math.max(0, +amount || 0);
  let base = amount;
  if (baseLiquidable > 0) base = Math.min(base, baseLiquidable * 0.10);
  const first = Math.min(base, 250), rest = Math.max(0, base - 250);
  const ded = first * 0.80 + rest * (recurrent ? 0.45 : 0.40);
  return { base, deduction: Math.round(ded * 100) / 100, realCost: Math.round((amount - ded) * 100) / 100, capped: base < amount };
}
function totals(donations, year, month) {
  const inY = donations.filter(d => +String(d.date).slice(0, 4) === year);
  const inM = inY.filter(d => +String(d.date).slice(5, 7) === month);
  const sum = a => Math.round(a.reduce((s, d) => s + (+d.amount || 0), 0) * 100) / 100;
  return { year: sum(inY), month: sum(inM), countYear: inY.length, donorsYear: new Set(inY.map(d => d.donorId)).size,
           byMonth: Array.from({ length: 12 }, (_, i) => sum(inY.filter(d => +String(d.date).slice(5, 7) === i + 1))) };
}
function summary182(donors, donations, year) {
  const rows = donors.map(dn => {
    const ds = donations.filter(d => d.donorId === dn.id && +String(d.date).slice(0, 4) === year);
    const total = Math.round(ds.reduce((s, d) => s + (+d.amount || 0), 0) * 100) / 100;
    return { donor: dn, total, count: ds.length, pct: total <= 250 ? 80 : Math.round((200 + (total - 250) * 0.40) / total * 1000) / 10 };
  }).filter(r => r.total > 0).sort((a, b) => b.total - a.total);
  return { rows, total: Math.round(rows.reduce((s, r) => s + r.total, 0) * 100) / 100 };
}
function toCSV(rows) {
  return rows.map(r => r.map(v => '"' + String(v ?? "").replace(/"/g, '""') + '"').join(";")).join("\n");
}
function parseCSV(text) {
  const lines = text.replace(/\r/g, "").split("\n").filter(l => l.trim());
  if (!lines.length) return [];
  const sep = lines[0].includes(";") ? ";" : ",";
  const split = l => { const out = []; let cur = "", q = false;
    for (const ch of l) { if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(cur.trim()); cur = ""; } else cur += ch; }
    out.push(cur.trim()); return out; };
  const head = split(lines[0]).map(h => h.toLowerCase());
  return lines.slice(1).map(l => { const v = split(l); const o = {}; head.forEach((h, i) => o[h] = v[i] ?? ""); return o; });
}
if (typeof module !== "undefined") module.exports = { deduction, totals, summary182, toCSV, parseCSV };

/* ---------- Estado demo local ---------- */
const LS = "colecta_db_v1";
let db = { users: [], session: null, donors: [], donations: [], campaigns: [], pledges: [] };
let me = null, tab = "panel", editingDonor = null;
function load() { try { db = JSON.parse(localStorage.getItem(LS)) || db; } catch (e) {} }
function save() { localStorage.setItem(LS, JSON.stringify(db)); }
async function hash(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("colecta:" + s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
const mine = arr => arr.filter(x => x.orgId === me.id);
function seed(user) {
  const y = new Date().getFullYear();
  const camps = [
    { id: uid(), orgId: user.id, name: "Banco de alimentos (ejemplo)", goal: 6000, description: "Alimentos para familias del barrio durante todo el año.", public: true },
    { id: uid(), orgId: user.id, name: "Reparación del tejado (ejemplo)", goal: 12000, description: "Arreglo urgente de goteras del salón parroquial.", public: true }];
  const donors = ["María García (ejemplo)", "Juan Pérez (ejemplo)", "Ana López (ejemplo)", "Empresa Solidaria SL (ejemplo)"].map((name, i) => ({
    id: uid(), orgId: user.id, name, nif: ["12345678Z", "87654321X", "11223344B", "B87654321"][i],
    email: "donante" + i + "@ejemplo.es", phone: "", consent: true, notes: "Dato de ejemplo" }));
  const donations = [];
  donors.forEach((dn, i) => { for (let m = 1; m <= 6; m++) donations.push({
    id: uid(), orgId: user.id, donorId: dn.id, campaignId: camps[i % 2].id,
    amount: [20, 50, 15, 200][i], date: y + "-" + String(m).padStart(2, "0") + "-05",
    method: METHODS[i % 4], recurring: i < 2, thanked: m < 6 }); });
  db.campaigns.push(...camps); db.donors.push(...donors); db.donations.push(...donations);
  db.pledges.push({ id: uid(), orgId: user.id, donorId: donors[0].id, amount: 20, frequency: "Mensual", nextDate: y + "-07-05", active: true });
}

/* ---------- Supabase (REST) ---------- */
let supaToken = (typeof localStorage !== "undefined" && localStorage.getItem("colecta_supa_token")) || "";
async function supa(path, opts = {}) {
  const r = await fetch(CFG.SUPABASE_URL + path, { ...opts, headers: {
    apikey: CFG.SUPABASE_ANON_KEY, Authorization: "Bearer " + (supaToken || CFG.SUPABASE_ANON_KEY),
    "Content-Type": "application/json", Prefer: "return=representation", ...(opts.headers || {}) } });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  if (!r.ok) throw new Error((j && (j.msg || j.message)) || "Error de Supabase");
  return j;
}
async function supaLoad() {
  const [orgs, donors, donations, campaigns, pledges] = await Promise.all([
    supa("/rest/v1/organizations?select=*"), supa("/rest/v1/donors?select=*"),
    supa("/rest/v1/donations?select=*"), supa("/rest/v1/campaigns?select=*"), supa("/rest/v1/recurring_pledges?select=*")]);
  let org = orgs[0];
  if (!org) {
    // Primera entrada tras confirmar el correo: crear la entidad en la nube.
    let pending = null;
    try { pending = JSON.parse(localStorage.getItem("colecta_pending_org") || "null"); } catch (e) {}
    if (!pending || !pending.name) {
      const name = (typeof prompt !== "undefined" && prompt("Nombre de tu entidad para crear tu cuenta en Colecta:")) || "";
      if (!name.trim()) throw new Error("Falta el nombre de la entidad.");
      pending = { name: name.trim(), nif: "", type: "Fundación" };
    }
    org = await supaInsert("organizations", { owner_id: me.userId, name: pending.name, nif: pending.nif || null, type: pending.type || "Fundación" });
    localStorage.removeItem("colecta_pending_org");
  }
  me = { id: org.id, email: me.email, org: { name: org.name, nif: org.nif, type: org.type, address: org.address || "", bizum: org.bizum || "" } };
  db.donors = donors.map(d => ({ id: d.id, orgId: d.org_id, name: d.name, nif: d.nif, email: d.email, phone: d.phone, consent: d.consent, notes: d.notes }));
  db.donations = donations.map(d => ({ id: d.id, orgId: d.org_id, donorId: d.donor_id, campaignId: d.campaign_id, amount: +d.amount, date: d.date, method: d.method, recurring: d.recurring, thanked: d.thanked }));
  db.campaigns = campaigns.map(c => ({ id: c.id, orgId: c.org_id, name: c.name, goal: +c.goal, description: c.description, public: c.is_public }));
  db.pledges = pledges.map(p => ({ id: p.id, orgId: p.org_id, donorId: p.donor_id, amount: +p.amount, frequency: p.frequency, nextDate: p.next_date, active: p.active }));
}
async function supaInsert(table, row) { const r = await supa("/rest/v1/" + table, { method: "POST", body: JSON.stringify(row) }); return r[0]; }
async function supaPatch(table, id, row) { await supa("/rest/v1/" + table + "?id=eq." + id, { method: "PATCH", body: JSON.stringify(row) }); }
async function supaDelete(table, id) { await supa("/rest/v1/" + table + "?id=eq." + id, { method: "DELETE" }); }

/* ---------- UI ---------- */
const $ = id => document.getElementById(id);
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.remove("hidden"); setTimeout(() => t.classList.add("hidden"), 3200); }
function show(view) { ["landing", "auth", "app", "publicCampaign"].forEach(v => $(v).classList.toggle("hidden", v !== view)); window.scrollTo(0, 0); }
let authMode = "register";
function openAuth(mode) {
  authMode = mode; show("auth");
  $("authTitle").textContent = mode === "register" ? "Crear cuenta de entidad" : "Entrar en Colecta";
  $("orgFields").style.display = mode === "register" ? "" : "none";
  $("authSubmit").textContent = mode === "register" ? "Crear cuenta" : "Entrar";
  $("authSwitch").textContent = mode === "register" ? "Ya tengo cuenta, entrar" : "Crear cuenta nueva";
  $("authModeNote").textContent = SUPA ? "Cuentas reales seguras por entidad." : "Modo demo: la cuenta y los datos quedan solo en este navegador.";
}
async function register(email, pass, org) {
  if (SUPA) {
    const r = await supa("/auth/v1/signup?redirect_to=" + encodeURIComponent(location.origin + location.pathname), { method: "POST", body: JSON.stringify({ email, password: pass }) });
    supaToken = r.access_token || ""; localStorage.setItem("colecta_supa_token", supaToken);
    localStorage.setItem("colecta_pending_org", JSON.stringify(org));
    if (!supaToken) throw new Error("Revisa tu correo para confirmar la cuenta y luego entra: tu entidad se creará al entrar por primera vez.");
    me = { email, userId: r.user.id };
    await supaInsert("organizations", { owner_id: r.user.id, name: org.name, nif: org.nif, type: org.type });
    await supaLoad(); return;
  }
  if (db.users.some(u => u.email === email)) throw new Error("Ese correo ya tiene cuenta. Entra con tu contraseña.");
  const user = { id: uid(), email, passHash: await hash(pass), org };
  db.users.push(user); db.session = user.id; save(); me = user;
}
async function login(email, pass) {
  if (SUPA) {
    const r = await supa("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email, password: pass }) });
    supaToken = r.access_token; localStorage.setItem("colecta_supa_token", supaToken);
    me = { email, userId: r.user.id }; await supaLoad(); return;
  }
  const user = db.users.find(u => u.email === email);
  if (!user || user.passHash !== await hash(pass)) throw new Error("Correo o contraseña incorrectos.");
  db.session = user.id; save(); me = user;
}
function enterApp() {
  show("app");
  $("orgTitle").textContent = me.org.name;
  $("orgSub").textContent = me.org.type + (me.org.nif ? " · NIF " + me.org.nif : "") + (SUPA ? "" : " · demo local");
  render();
}
const donorName = id => (mine(db.donors).find(d => d.id === id) || {}).name || "Donante";
const campName = id => (mine(db.campaigns).find(c => c.id === id) || {}).name || "General";

function render() {
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  ({ panel: vPanel, donantes: vDonantes, donativos: vDonativos, campanas: vCampanas,
     certificados: vCertificados, resumen: vResumen, datos: vDatos })[tab]();
}
function vPanel() {
  const now = new Date(), t = totals(mine(db.donations), now.getFullYear(), now.getMonth() + 1);
  const max = Math.max(1, ...t.byMonth);
  const pendingThanks = mine(db.donations).filter(d => !d.thanked).slice(-5).reverse();
  const pledges = mine(db.pledges).filter(p => p.active);
  $("tabContent").innerHTML = `
    <div class="kpis">
      <div class="kpi"><strong>${eur(t.month)}</strong><span>este mes</span></div>
      <div class="kpi"><strong>${eur(t.year)}</strong><span>en ${now.getFullYear()}</span></div>
      <div class="kpi"><strong>${t.donorsYear}</strong><span>donantes este año</span></div>
      <div class="kpi"><strong>${eur(pledges.reduce((s,p)=>s+(+p.amount||0),0))}</strong><span>promesas recurrentes / periodo</span></div>
    </div>
    <section class="card"><h3>Donativos por mes (${now.getFullYear()})</h3>
      <div class="bars">${t.byMonth.map((v,i)=>`<div class="bar"><span>${v?eur(v):""}</span><i style="height:${Math.max(3,v/max*110)}px"></i><span>${"EFMAMJJASOND"[i]}</span></div>`).join("")}</div></section>
    <section class="card"><h3>🙏 Agradecimientos pendientes</h3>
      ${pendingThanks.length ? pendingThanks.map(d=>`<p class="row"><span>${esc(donorName(d.donorId))} · ${eur(d.amount)} · ${esc(d.date)}</span><span class="spacer"></span><button class="btn small" data-thank="${d.id}">Marcar agradecido</button></p>`).join("") : "<p>Todo agradecido. 🎉</p>"}
    </section>
    <section class="card"><h3>Registrar donativo rápido</h3>${donationForm()}</section>`;
  bindDonationForm(); bindThanks();
}
function donationForm() {
  const donors = mine(db.donors), camps = mine(db.campaigns);
  if (!donors.length) return "<p>Primero añade un donante en la pestaña Donantes.</p>";
  return `<form id="donForm" class="formgrid">
    <label>Donante<select id="donDonor">${donors.map(d=>`<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select></label>
    <label>Importe (€)<input id="donAmount" type="number" min="0.01" step="0.01" required value="20"></label>
    <label>Fecha<input id="donDate" type="date" required value="${new Date().toISOString().slice(0,10)}"></label>
    <label>Método<select id="donMethod">${METHODS.map(m=>`<option>${m}</option>`).join("")}</select></label>
    <label>Campaña<select id="donCampaign"><option value="">General</option>${camps.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join("")}</select></label>
    <label class="check"><input id="donRecurring" type="checkbox"> Recurrente</label>
    <button class="btn primary">Guardar donativo</button></form>`;
}
function bindDonationForm() {
  const f = $("donForm"); if (!f) return;
  f.onsubmit = async e => { e.preventDefault();
    const d = { id: uid(), orgId: me.id, donorId: $("donDonor").value, campaignId: $("donCampaign").value || null,
      amount: +$("donAmount").value, date: $("donDate").value, method: $("donMethod").value,
      recurring: $("donRecurring").checked, thanked: false };
    if (SUPA) { const r = await supaInsert("donations", { org_id: me.id, donor_id: d.donorId, campaign_id: d.campaignId, amount: d.amount, date: d.date, method: d.method, recurring: d.recurring }); d.id = r.id; }
    db.donations.push(d); save(); toast("Donativo guardado: " + eur(d.amount)); render(); };
}
function bindThanks() {
  document.querySelectorAll("[data-thank]").forEach(b => b.onclick = async () => {
    const d = db.donations.find(x => x.id === b.dataset.thank); d.thanked = true;
    if (SUPA) await supaPatch("donations", d.id, { thanked: true });
    save(); toast("Agradecimiento marcado 🙏"); render(); });
}
function vDonantes() {
  const donors = mine(db.donors);
  $("tabContent").innerHTML = `
    <section class="card"><h3>${editingDonor ? "Editar" : "Nuevo"} donante</h3>
      <form id="donorForm" class="formgrid">
        <label>Nombre<input id="dnName" required value="${editingDonor?esc(editingDonor.name):""}"></label>
        <label>NIF<input id="dnNif" value="${editingDonor?esc(editingDonor.nif||""):""}" placeholder="Para el certificado"></label>
        <label>Correo<input id="dnEmail" type="email" value="${editingDonor?esc(editingDonor.email||""):""}"></label>
        <label>Teléfono<input id="dnPhone" value="${editingDonor?esc(editingDonor.phone||""):""}"></label>
        <label class="check"><input id="dnConsent" type="checkbox" ${!editingDonor||editingDonor.consent?"checked":""}> Consentimiento para comunicaciones</label>
        <button class="btn primary">${editingDonor ? "Guardar cambios" : "Añadir donante"}</button>
        ${editingDonor ? '<button type="button" class="btn" id="dnCancel">Cancelar</button>' : ""}
      </form></section>
    <section class="card"><div class="row"><h3>Donantes (${donors.length})</h3><span class="spacer"></span>
      <input id="dnSearch" placeholder="Buscar…" style="max-width:240px"></div>
      <div class="tablewrap"><table><thead><tr><th>Nombre</th><th>NIF</th><th>Total año</th><th>Donativos</th><th></th></tr></thead>
      <tbody id="dnRows"></tbody></table></div></section>`;
  const y = new Date().getFullYear();
  const draw = q => { $("dnRows").innerHTML = donors.filter(d => d.name.toLowerCase().includes(q)).map(d => {
      const ds = mine(db.donations).filter(x => x.donorId === d.id && +x.date.slice(0,4) === y);
      return `<tr><td>${esc(d.name)}</td><td>${esc(d.nif||"—")}</td><td>${eur(ds.reduce((s,x)=>s+x.amount,0))}</td><td>${ds.length}</td>
        <td class="row"><button class="btn small" data-edit="${d.id}">Editar</button><button class="btn small danger" data-del="${d.id}">Borrar</button></td></tr>`; }).join("") || '<tr><td colspan="5">Sin resultados</td></tr>';
    document.querySelectorAll("[data-edit]").forEach(b => b.onclick = () => { editingDonor = donors.find(d => d.id === b.dataset.edit); render(); });
    document.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
      if (!confirm("¿Borrar este donante y sus donativos?")) return;
      if (SUPA) await supaDelete("donors", b.dataset.del);
      db.donors = db.donors.filter(d => d.id !== b.dataset.del);
      db.donations = db.donations.filter(d => d.donorId !== b.dataset.del); save(); render(); }); };
  draw(""); $("dnSearch").oninput = e => draw(e.target.value.toLowerCase());
  if ($("dnCancel")) $("dnCancel").onclick = () => { editingDonor = null; render(); };
  $("donorForm").onsubmit = async e => { e.preventDefault();
    const data = { name: $("dnName").value.trim(), nif: $("dnNif").value.trim(), email: $("dnEmail").value.trim(),
      phone: $("dnPhone").value.trim(), consent: $("dnConsent").checked };
    if (editingDonor) { Object.assign(editingDonor, data);
      if (SUPA) await supaPatch("donors", editingDonor.id, data); editingDonor = null; }
    else { const d = { id: uid(), orgId: me.id, notes: "", ...data };
      if (SUPA) { const r = await supaInsert("donors", { org_id: me.id, ...data }); d.id = r.id; }
      db.donors.push(d); }
    save(); toast("Donante guardado"); render(); };
}
function vDonativos() {
  const ds = mine(db.donations).slice().sort((a,b)=>b.date.localeCompare(a.date));
  $("tabContent").innerHTML = `<section class="card"><h3>Registrar donativo</h3>${donationForm()}</section>
    <section class="card"><h3>Donativos (${ds.length})</h3><div class="tablewrap"><table>
    <thead><tr><th>Fecha</th><th>Donante</th><th>Importe</th><th>Método</th><th>Campaña</th><th>Gracias</th><th></th></tr></thead>
    <tbody>${ds.slice(0,100).map(d=>`<tr><td>${esc(d.date)}</td><td>${esc(donorName(d.donorId))}</td><td>${eur(d.amount)}</td>
      <td>${esc(d.method)}${d.recurring?' <span class="badge">recurrente</span>':""}</td><td>${esc(campName(d.campaignId))}</td>
      <td>${d.thanked?"✓":`<button class="btn small" data-thank="${d.id}">Agradecer</button>`}</td>
      <td><button class="btn small danger" data-deldon="${d.id}">Borrar</button></td></tr>`).join("")}</tbody></table></div></section>
    <section class="card"><h3>Promesas recurrentes</h3>
      ${mine(db.pledges).map(p=>`<p class="row"><span>${esc(donorName(p.donorId))} · ${eur(p.amount)} · ${esc(p.frequency)} · próximo ${esc(p.nextDate||"—")}</span></p>`).join("") || "<p>Sin promesas todavía.</p>"}
      <form id="pledgeForm" class="formgrid">
        <label>Donante<select id="plDonor">${mine(db.donors).map(d=>`<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select></label>
        <label>Importe (€)<input id="plAmount" type="number" min="1" step="1" value="20"></label>
        <label>Frecuencia<select id="plFreq"><option>Mensual</option><option>Trimestral</option><option>Anual</option></select></label>
        <label>Próxima fecha<input id="plDate" type="date"></label>
        <button class="btn primary">Añadir promesa</button></form></section>`;
  bindDonationForm(); bindThanks();
  document.querySelectorAll("[data-deldon]").forEach(b => b.onclick = async () => {
    if (SUPA) await supaDelete("donations", b.dataset.deldon);
    db.donations = db.donations.filter(d => d.id !== b.dataset.deldon); save(); render(); });
  $("pledgeForm").onsubmit = async e => { e.preventDefault();
    const p = { id: uid(), orgId: me.id, donorId: $("plDonor").value, amount: +$("plAmount").value,
      frequency: $("plFreq").value, nextDate: $("plDate").value, active: true };
    if (SUPA) { const r = await supaInsert("recurring_pledges", { org_id: me.id, donor_id: p.donorId, amount: p.amount, frequency: p.frequency, next_date: p.nextDate || null }); p.id = r.id; }
    db.pledges.push(p); save(); toast("Promesa añadida"); render(); };
}
function vCampanas() {
  const camps = mine(db.campaigns);
  $("tabContent").innerHTML = `<section class="card"><h3>Nueva campaña</h3>
    <form id="campForm" class="formgrid">
      <label>Nombre<input id="cpName" required placeholder="Ej. Campaña de Navidad"></label>
      <label>Objetivo (€)<input id="cpGoal" type="number" min="1" step="10" value="3000"></label>
      <label>Descripción<input id="cpDesc" placeholder="Para qué se usará el dinero"></label>
      <button class="btn primary">Crear campaña</button></form></section>
    ${camps.map(c => { const raised = mine(db.donations).filter(d=>d.campaignId===c.id).reduce((s,d)=>s+d.amount,0);
      const pct = Math.min(100, c.goal ? raised / c.goal * 100 : 0);
      return `<section class="card"><h3>${esc(c.name)}</h3><p>${esc(c.description||"")}</p>
        <div class="progress"><i style="width:${pct}%"></i></div>
        <p><strong>${eur(raised)}</strong> de ${eur(c.goal)} · ${pct.toFixed(0)} %</p>
        <div class="row"><button class="btn small" data-share="${c.id}">Copiar enlace público</button>
        <button class="btn small" data-view="${c.id}">Ver página pública</button></div></section>`; }).join("")}`;
  $("campForm").onsubmit = async e => { e.preventDefault();
    const c = { id: uid(), orgId: me.id, name: $("cpName").value.trim(), goal: +$("cpGoal").value,
      description: $("cpDesc").value.trim(), public: true };
    if (SUPA) { const r = await supaInsert("campaigns", { org_id: me.id, name: c.name, goal: c.goal, description: c.description, is_public: true }); c.id = r.id; }
    db.campaigns.push(c); save(); toast("Campaña creada"); render(); };
  document.querySelectorAll("[data-share]").forEach(b => b.onclick = () => {
    const url = location.origin + location.pathname + "?campana=" + b.dataset.share;
    navigator.clipboard && navigator.clipboard.writeText(url); toast("Enlace copiado: " + url); });
  document.querySelectorAll("[data-view]").forEach(b => b.onclick = () => showPublicCampaign(b.dataset.view));
}
function showPublicCampaign(id) {
  const c = db.campaigns.find(x => x.id === id);
  if (!c) { toast("Campaña no encontrada en este navegador (demo local)."); return; }
  const org = (db.users.find(u => u.id === c.orgId) || {}).org || (me && me.org) || { name: "Entidad" };
  const raised = db.donations.filter(d => d.campaignId === id).reduce((s,d)=>s+d.amount,0);
  const pct = Math.min(100, c.goal ? raised / c.goal * 100 : 0);
  show("publicCampaign");
  $("publicCampaign").innerHTML = `<section class="card" style="text-align:center">
    <p class="muted">${esc(org.name)}</p><h1>${esc(c.name)}</h1><p class="lead">${esc(c.description||"")}</p>
    <div class="progress" style="max-width:520px;margin:20px auto"><i style="width:${pct}%"></i></div>
    <p><strong>${eur(raised)}</strong> recaudados de ${eur(c.goal)} · ${pct.toFixed(0)} %</p>
    ${org.bizum ? `<p>📱 Bizum: <strong>${esc(org.bizum)}</strong></p>` : ""}
    <p class="muted">Donar a entidades acogidas a la Ley 49/2002 puede deducir el 80 % de los primeros 250 € en tu IRPF (orientativo).</p>
    <button class="btn" onclick="location.href=location.pathname">Volver a Colecta</button></section>`;
}
function certHTML(donor, year) {
  const ds = mine(db.donations).filter(d => d.donorId === donor.id && +d.date.slice(0,4) === year);
  const total = ds.reduce((s,d)=>s+d.amount,0);
  return `<div class="cert"><h2>Certificado de donación</h2>
    <p><strong>${esc(me.org.name)}</strong>${me.org.nif ? " · NIF " + esc(me.org.nif) : ""}${me.org.address ? " · " + esc(me.org.address) : ""}</p>
    <p>Certifica que <strong>${esc(donor.name)}</strong>${donor.nif ? " (NIF " + esc(donor.nif) + ")" : ""} ha realizado donativos durante el año <strong>${year}</strong> por un importe total de <strong>${eur(total)}</strong> en ${ds.length} aportación(es), con carácter irrevocable y destino a los fines propios de la entidad.</p>
    <p>Fecha de emisión: ${new Date().toLocaleDateString("es-ES")}</p>
    <p style="margin-top:44px">Firma y sello de la entidad: ______________________</p>
    <p class="muted small">Borrador orientativo generado por Colecta. Revisa datos, régimen fiscal aplicable y normativa vigente antes de emitirlo oficialmente.</p></div>`;
}
function vCertificados() {
  const y = new Date().getFullYear();
  $("tabContent").innerHTML = `<section class="card"><h3>Certificado anual por donante</h3>
    <form id="certForm" class="formgrid">
      <label>Donante<select id="certDonor">${mine(db.donors).map(d=>`<option value="${d.id}">${esc(d.name)}</option>`).join("")}</select></label>
      <label>Año<input id="certYear" type="number" value="${y}" min="2020" max="2100"></label>
      <button class="btn primary">Generar certificado</button>
      <button type="button" class="btn" id="certPrint">Imprimir / guardar PDF</button></form>
    <div id="certOut"></div></section>`;
  const gen = () => { const dn = mine(db.donors).find(d => d.id === $("certDonor").value);
    if (dn) $("certOut").innerHTML = certHTML(dn, +$("certYear").value); };
  $("certForm").onsubmit = e => { e.preventDefault(); gen(); };
  $("certPrint").onclick = () => { gen(); $("printArea").innerHTML = $("certOut").innerHTML; window.print(); };
  if (mine(db.donors).length) gen();
}
function vResumen() {
  const y = new Date().getFullYear();
  $("tabContent").innerHTML = `<section class="card"><h3>Resumen anual tipo modelo 182 (borrador orientativo)</h3>
    <p class="muted">Listado de donantes del año con importe total para preparar la declaración informativa de donativos. <strong>No es la presentación oficial</strong>: revisa normativa vigente, claves y porcentajes con tu gestoría antes de presentarlo en la Agencia Tributaria.</p>
    <form id="resForm" class="formgrid"><label>Año<input id="resYear" type="number" value="${y}"></label>
    <button class="btn primary">Generar resumen</button>
    <button type="button" class="btn" id="resCsv">Exportar CSV</button></form>
    <div id="resOut"></div></section>`;
  const gen = () => { const s = summary182(mine(db.donors), mine(db.donations), +$("resYear").value);
    $("resOut").innerHTML = `<div class="tablewrap"><table><thead><tr><th>Donante</th><th>NIF</th><th>Donativos</th><th>Importe</th><th>% deducción orientativo</th></tr></thead>
      <tbody>${s.rows.map(r=>`<tr><td>${esc(r.donor.name)}</td><td>${esc(r.donor.nif||"⚠️ falta")}</td><td>${r.count}</td><td>${eur(r.total)}</td><td>${r.pct} %</td></tr>`).join("")}</tbody>
      <tfoot><tr><th>Total</th><th></th><th></th><th>${eur(s.total)}</th><th></th></tr></tfoot></table></div>
      ${s.rows.some(r=>!r.donor.nif) ? '<p class="muted">⚠️ Hay donantes sin NIF: no podrán incluirse correctamente hasta completarlo.</p>' : ""}`;
    return s; };
  $("resForm").onsubmit = e => { e.preventDefault(); gen(); };
  $("resCsv").onclick = () => { const s = gen();
    download("resumen-182-" + $("resYear").value + ".csv",
      toCSV([["Donante","NIF","Donativos","Importe","Pct_deduccion_orientativo"],
             ...s.rows.map(r=>[r.donor.name, r.donor.nif||"", r.count, r.total, r.pct])])); };
  gen();
}
function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\ufeff" + text], { type: "text/csv;charset=utf-8" }));
  a.download = name; a.click(); URL.revokeObjectURL(a.href);
}
function vDatos() {
  $("tabContent").innerHTML = `
    <section class="card"><h3>Datos de la entidad</h3>
      <form id="orgForm" class="formgrid">
        <label>Nombre<input id="ofName" value="${esc(me.org.name)}"></label>
        <label>NIF<input id="ofNif" value="${esc(me.org.nif||"")}"></label>
        <label>Dirección<input id="ofAddress" value="${esc(me.org.address||"")}"></label>
        <label>Bizum para donar<input id="ofBizum" value="${esc(me.org.bizum||"")}" placeholder="Código o teléfono"></label>
        <button class="btn primary">Guardar entidad</button></form></section>
    <section class="card"><h3>Importar CSV</h3>
      <p class="muted">Donantes: columnas <code>nombre;nif;email;telefono</code>. Donativos: <code>donante;importe;fecha;metodo;campana</code> (fecha AAAA-MM-DD).</p>
      <div class="row"><label class="btn">Importar donantes<input id="impDonors" type="file" accept=".csv" hidden></label>
      <label class="btn">Importar donativos<input id="impDonations" type="file" accept=".csv" hidden></label></div></section>
    <section class="card"><h3>Exportar</h3><div class="row">
      <button class="btn" id="expDonors">Donantes CSV</button>
      <button class="btn" id="expDonations">Donativos CSV</button></div>
      <p class="muted small">RGPD: trata los datos de donantes con minimización, consentimiento y acceso restringido. Exporta solo para fines legítimos de la entidad.</p></section>`;
  $("orgForm").onsubmit = async e => { e.preventDefault();
    Object.assign(me.org, { name: $("ofName").value, nif: $("ofNif").value, address: $("ofAddress").value, bizum: $("ofBizum").value });
    if (SUPA) await supaPatch("organizations", me.id, { name: me.org.name, nif: me.org.nif, address: me.org.address, bizum: me.org.bizum });
    save(); toast("Entidad guardada"); enterApp(); };
  $("expDonors").onclick = () => download("donantes.csv", toCSV([["nombre","nif","email","telefono","consentimiento"],
    ...mine(db.donors).map(d=>[d.name,d.nif||"",d.email||"",d.phone||"",d.consent?"si":"no"])]));
  $("expDonations").onclick = () => download("donativos.csv", toCSV([["donante","importe","fecha","metodo","campana","recurrente"],
    ...mine(db.donations).map(d=>[donorName(d.donorId),d.amount,d.date,d.method,campName(d.campaignId),d.recurring?"si":"no"])]));
  const readFile = (input, fn) => input.onchange = () => { const f = input.files[0]; if (!f) return;
    f.text().then(t => { fn(parseCSV(t)); save(); toast("Importación hecha"); render(); }); };
  readFile($("impDonors"), rows => rows.forEach(r => { if (r.nombre) db.donors.push({ id: uid(), orgId: me.id,
    name: r.nombre, nif: r.nif || "", email: r.email || "", phone: r.telefono || "", consent: true, notes: "" }); }));
  readFile($("impDonations"), rows => rows.forEach(r => {
    let dn = mine(db.donors).find(d => d.name.toLowerCase() === String(r.donante||"").toLowerCase());
    if (!dn && r.donante) { dn = { id: uid(), orgId: me.id, name: r.donante, nif: "", email: "", phone: "", consent: true, notes: "" }; db.donors.push(dn); }
    let cp = mine(db.campaigns).find(c => c.name.toLowerCase() === String(r.campana||"").toLowerCase());
    if (dn && +r.importe) db.donations.push({ id: uid(), orgId: me.id, donorId: dn.id, campaignId: cp ? cp.id : null,
      amount: +String(r.importe).replace(",", "."), date: r.fecha || new Date().toISOString().slice(0,10),
      method: r.metodo || "Transferencia", recurring: false, thanked: false }); }));
}

/* ---------- Calculadora pública ---------- */
function calcUpdate() {
  const r = deduction(+$("calcAmount").value, $("calcRecurrent").checked, +$("calcBase").value || 0);
  $("calcOut").innerHTML = `Donando <strong>${eur(+$("calcAmount").value)}</strong> deduces unos <strong>${eur(r.deduction)}</strong> en tu IRPF. Coste real aproximado: <strong>${eur(r.realCost)}</strong>.` +
    (r.capped ? `<br><span class="muted">Aplicado el límite del 10 % de tu base liquidable: base de deducción ${eur(r.base)}.</span>` : "");
}

/* ---------- Arranque ---------- */
if (typeof document !== "undefined") {
  load();
  $("modeNote").textContent = SUPA ? "Cuentas reales por entidad activadas." : "Demo jugable sin registro: los datos quedan solo en tu navegador.";
  ["calcAmount","calcBase","calcRecurrent"].forEach(id => $(id).addEventListener("input", calcUpdate)); calcUpdate();
  document.querySelectorAll("[data-go]").forEach(b => b.onclick = () => openAuth("register"));
  $("navRegister").onclick = () => openAuth("register");
  $("navLogin").onclick = () => openAuth("login");
  $("brandHome").onclick = e => { e.preventDefault(); show(me ? "app" : "landing"); };
  $("authSwitch").onclick = e => { e.preventDefault(); openAuth(authMode === "register" ? "login" : "register"); };
  $("authForm").onsubmit = async e => { e.preventDefault();
    try {
      const email = $("authEmail").value.trim().toLowerCase(), pass = $("authPass").value;
      if (authMode === "register") await register(email, pass, { name: $("orgName").value.trim() || "Mi entidad",
        type: $("orgType").value, nif: $("orgNif").value.trim(), address: "", bizum: "" });
      else await login(email, pass);
      enterApp(); toast("Bienvenido a Colecta");
    } catch (err) { toast(err.message); } };
  $("demoBtn").onclick = async () => {
    let user = db.users.find(u => u.email === "demo@colecta.es");
    if (!user) { user = { id: uid(), email: "demo@colecta.es", passHash: await hash("demo"),
      org: { name: "Fundación Esperanza (ejemplo)", type: "Fundación", nif: "G12345678", address: "Calle Ejemplo 1, Madrid", bizum: "01234" } };
      db.users.push(user); seed(user); }
    db.session = user.id; save(); me = user; enterApp(); toast("Demo con datos de ejemplo"); };
  $("logoutBtn").onclick = () => { me = null; db.session = null; supaToken = "";
    localStorage.removeItem("colecta_supa_token"); save(); show("landing"); };
  document.querySelectorAll("#tabs button").forEach(b => b.onclick = () => { tab = b.dataset.tab; render(); });
  const camp = new URLSearchParams(location.search).get("campana");
  if (camp) showPublicCampaign(camp);
  else if (!SUPA && db.session) { const u = db.users.find(x => x.id === db.session); if (u) { me = u; enterApp(); } }
}
