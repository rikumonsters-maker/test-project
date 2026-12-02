import { initShift } from "./shift.js";
import { initBudget } from "./budget.js";
import { initCalendar } from "./calendar.js";
import { createPersonalSync } from "./personal-sync.mjs";
import { activateMainPage, activateMoneyView, observeNavIndicator, updateNavIndicator } from "./navigation.mjs";
import { parsePersonalBackup } from "./backup-import.mjs";
import { initShared } from "./shared.js";
import { initProfile } from "./profile.js";
import QrScanner from "./vendor/qr-scanner.min.js";
import qrcode from "./vendor/qrcode-generator.js";
import { LEGACY_STORAGE_KEY, userStorageKey, readStoredState, savePersonalState, mergeLegacyNonEventState } from "./storage.mjs";
import { API_BASE } from "./config.mjs";
import { initTheme, normalizeTheme, setTheme } from "./theme.mjs";
import { initNotificationCenter } from "./notifications.mjs";
import { initCardTilt } from "./card-tilt.mjs";
import { renderPersonalSyncStatus } from "./personal-sync-status.mjs";
import { initHomeCards } from "./home-cards.mjs";

const CATEGORIES = ["食費", "交通", "娯楽", "買い物", "交際費", "固定費", "その他"];
const money = new Intl.NumberFormat("ja-JP", { maximumFractionDigits:0 });
const monthLabel = new Intl.DateTimeFormat("ja-JP", { year:"numeric", month:"long" });
const dateLabel = new Intl.DateTimeFormat("ja-JP", { year:"numeric", month:"long", day:"numeric", weekday:"short" });
const $ = (id) => document.getElementById(id);
initCardTilt();
const emptyBudget = { fixed:"", saving:"", spent:"" };

let activeStorageKey = null;
let currentUser = null;
let syncStorageWarning = "";
let syncStatusMessage = "";
let syncChoiceActive = false;
function renderSettingsSyncState() {
  const el = $("settings-sync-state");
  if (!el) return;
  const active = syncChoiceActive || Boolean(personalSync?.isActive?.());
  if (!active) {
    el.className = "status";
    el.setAttribute("role", "status");
    el.textContent = "同期未開始：個人予定のクラウド同期はまだ開始していません（端末内に保存されています）。";
    return;
  }
  const raw = syncStorageWarning && syncStatusMessage && syncStatusMessage !== "同期完了" && syncStatusMessage !== "同期中…"
    ? `${syncStorageWarning} ${syncStatusMessage}`
    : syncStorageWarning || syncStatusMessage;
  const text = String(raw || "").trim();
  if (text === "同期中…") {
    el.className = "status";
    el.setAttribute("role", "status");
    el.textContent = "同期中… クラウドと個人予定を同期しています。";
    return;
  }
  if (/失敗|オフライン|不足|確認できません/.test(text)) {
    el.className = "status error";
    el.setAttribute("role", "alert");
    el.textContent = text;
    return;
  }
  if (/未同期の変更|競合|復元予定は両方保管しました/.test(text)) {
    el.className = "status caution";
    el.setAttribute("role", "status");
    el.textContent = text;
    return;
  }
  el.className = "status safe";
  el.setAttribute("role", "status");
  el.textContent = "同期有効：クラウドと自動同期しています（同期完了）。";
}
function updatePersonalSyncStatus(message) {
  syncStatusMessage = message || "";
  const important = syncStorageWarning && syncStatusMessage && syncStatusMessage !== "同期完了" && syncStatusMessage !== "同期中…"
    ? `${syncStorageWarning} ${syncStatusMessage}`
    : syncStorageWarning || syncStatusMessage;
  renderPersonalSyncStatus($("personal-sync-card"), $("personal-sync-status"), important);
  renderSettingsSyncState();
}
function emptyState() {
  return { shifts:{}, events:{}, expenses:{}, hourly:"", manualIncome:"", incomeMode:"auto", theme:"system", budget:{ ...emptyBudget }, groups:[], pendingGroupMonths:{}, pendingGroupShiftMonths:{} };
}
function loadState(key) {
  try {
    const saved = readStoredState(localStorage, key);
    const pendingGroupMonths = saved.pendingGroupMonths && typeof saved.pendingGroupMonths === "object" ? saved.pendingGroupMonths : {};
    if (key === LEGACY_STORAGE_KEY && !Array.isArray(saved.groups) && saved.shared?.groupId) {
      const pending = (pendingGroupMonths[saved.shared.groupId] ||= {});
      for (const key of [...Object.keys(saved.shifts || {}), ...Object.keys(saved.events || {})]) {
        if (/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(key)) pending[key.slice(0, 7)] = 1;
      }
    }
    return {
      shifts:saved.shifts && typeof saved.shifts === "object" ? saved.shifts : {},
      events:saved.events && typeof saved.events === "object" ? saved.events : {},
      expenses:saved.expenses && typeof saved.expenses === "object" ? saved.expenses : {},
      hourly:saved.hourly ?? "",
      manualIncome:saved.manualIncome ?? "",
      incomeMode:saved.incomeMode === "manual" ? "manual" : "auto",
      theme:normalizeTheme(saved.theme),
      budget:{ ...emptyBudget, ...(saved.budget || {}) },
      groups:[],
      pendingGroupMonths,
      pendingGroupShiftMonths:saved.pendingGroupShiftMonths && typeof saved.pendingGroupShiftMonths === "object" ? saved.pendingGroupShiftMonths : {},
    };
  } catch {
    return emptyState();
  }
}

const state = emptyState();
const today = new Date();
const firstOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
const view = {
  shiftMonth:new Date(firstOfMonth),
  budgetMonth:new Date(firstOfMonth),
  agendaMonth:new Date(firstOfMonth),
  groupMonth:new Date(firstOfMonth),
  shiftDate:dateKey(today),
  expenseDate:dateKey(today),
  agendaDate:dateKey(today),
  groupDate:dateKey(today),
  editingExpenseId:null,
  editingEventId:null,
  editingEventDate:null,
  wageEstimate:null,
  wageTimer:null,
  budgetTimer:null,
  wageRequest:0,
  budgetRequest:0,
};

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;
}
function parseDate(key) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
}
function formatMoney(value) {
  return `¥${money.format(Math.round(value || 0))}`;
}
function formatHours(minutes) {
  return `${(minutes / 60).toFixed(2).replace(/\.0+$|(?<=\.[0-9])0$/, "")}時間`;
}
function saveState({writeExpenses=false,expectedExpenses} = {}) {
  if (!activeStorageKey) return;
  const raw = localStorage.getItem(activeStorageKey);
  const storedExpenses = raw===null ? {} : (JSON.parse(raw)?.expenses ?? {});
  if (writeExpenses && JSON.stringify(storedExpenses)!==JSON.stringify(expectedExpenses ?? {})) {
    throw new Error("別のタブで支出が更新されました。内容を開き直してください。");
  }
  savePersonalState(localStorage, activeStorageKey, {
    ...state, expenses:writeExpenses || raw===null ? state.expenses : storedExpenses,
  });
}
function changeMonth(month, offset) {
  return new Date(month.getFullYear(), month.getMonth() + offset, 1);
}
function monthPrefix(month) {
  return `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2,"0")}-`;
}
function status(element, type, icon, headingText, message) {
  element.className = `status ${type}`;
  const iconNode = document.createElement("span");
  const content = document.createElement("div");
  const heading = document.createElement("strong");
  const text = document.createElement("p");
  iconNode.textContent = icon;
  heading.textContent = headingText;
  text.textContent = message;
  content.append(heading, text);
  element.replaceChildren(iconNode, content);
}
async function requestJson(path, { method = "POST", payload, signal, cache } = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    credentials:"include",
    signal,
    cache,
    headers:{ "Content-Type":"application/json" },
    body:payload === undefined ? undefined : JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && !path.startsWith("/api/auth/")) void confirmSession();
  if (!response.ok) {
    const error = new Error(data.error || `通信に失敗しました（${response.status}）`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}
async function postJson(path, payload) {
  return requestJson(path, { payload });
}
function makeId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function bindTimeInput(fieldId, pickerId) {
  const field = $(fieldId);
  const picker = $(pickerId);
  field.addEventListener("input", () => {
    const digits = field.value.replace(/\D/g, "").slice(0, 4);
    if (digits.length > 2) field.value = `${digits.slice(0, 2)}:${digits.slice(2)}`;
    if (/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(field.value)) picker.value = field.value;
  });
  picker.addEventListener("input", () => { field.value = picker.value; });
  picker.addEventListener("change", () => { field.value = picker.value; });
}
function animateCalendarElement(element, keyframes) {
  if (!element || typeof element.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const animation of element.getAnimations()) animation.cancel();
  element.animate(keyframes, { duration:200, easing:"cubic-bezier(.2,.75,.3,1)" });
}
function animateCalendarMonth(calendar) {
  animateCalendarElement(calendar, [
    { opacity:.78, transform:"translateX(7px)" },
    { opacity:1, transform:"translateX(0)" },
  ]);
}
const calendarDetailAnimations = new WeakMap();
function animateCalendarDetails(panel) {
  if (!panel) return false;
  calendarDetailAnimations.get(panel)?.cancel();
  calendarDetailAnimations.delete(panel);
  if (typeof panel.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  const animation = panel.animate([
    { opacity:.87, transform:"perspective(900px) translate3d(0, 10px, -16px) scale(.99)" },
    { opacity:1, transform:"perspective(900px) translate3d(0, 0, 0) scale(1)" },
  ], { duration:220, easing:"cubic-bezier(.16, 1, .3, 1)", fill:"none" });
  calendarDetailAnimations.set(panel, animation);
  animation.addEventListener("finish", () => {
    if (calendarDetailAnimations.get(panel) !== animation) return;
    calendarDetailAnimations.delete(panel);
    animation.cancel();
  }, { once:true });
  animation.addEventListener("cancel", () => {
    if (calendarDetailAnimations.get(panel) === animation) calendarDetailAnimations.delete(panel);
  }, { once:true });
  return animation;
}
function renderMonthCalendar({ calendarId, month, selectedDate, mode, onSelect, getEntries, maxEntries = Infinity }) {
  const calendar = $(calendarId);
  const monthKey = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2,"0")}`;
  const previousMonthKey = calendar.dataset.renderedMonthKey;
  calendar.querySelectorAll(".calendar-day").forEach((cell) => cell.remove());
  calendar.dataset.renderedMonthKey = monthKey;
  $(calendar.dataset.monthLabel).textContent = monthLabel.format(month);
  const offset = new Date(month.getFullYear(), month.getMonth(), 1).getDay();
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = Math.ceil((offset + count) / 7) * 7;

  for (let index = 0; index < cells; index += 1) {
    const date = new Date(month.getFullYear(), month.getMonth(), index - offset + 1);
    const key = dateKey(date);
    const cell = document.createElement("button");
    const number = document.createElement("span");
    cell.type = "button";
    cell.className = "day calendar-day";
    cell.setAttribute("role", "gridcell");
    cell.setAttribute("aria-pressed", String(key === selectedDate));
    if (date.getMonth() !== month.getMonth()) cell.classList.add("outside");
    if (key === selectedDate) cell.classList.add("selected");
    if (key === dateKey(today)) cell.classList.add("today");
    number.className = "day-number";
    number.textContent = String(date.getDate());
    cell.append(number);

    const value = getEntries ? getEntries(key) : calendarValue(mode, key);
    if (Array.isArray(value)) {
      for (const entry of value.slice(0, maxEntries)) {
        const detail = document.createElement("span");
        detail.className = `day-value ${entry.type === "busy" ? "calendar-busy" : entry.type === "wish" ? "calendar-wish" : entry.type === "tentative" ? "calendar-tentative" : entry.type === "shift" ? "calendar-shift" : entry.type === "shift-time" ? "calendar-shift-time" : entry.type === "shift-wage" ? "calendar-shift-wage" : "calendar-event"}`;
        detail.textContent = entry.label;
        if (entry.ariaLabel) detail.title = entry.ariaLabel;
        cell.append(detail);
      }
      if (value.length > maxEntries) {
        const more = document.createElement("span");
        more.className = "calendar-more";
        more.textContent = `ほか${value.length - maxEntries}件`;
        cell.append(more);
      }
      if (value.length) cell.classList.add("has-entry");
    } else if (value) {
      cell.classList.add("has-entry");
      const detail = document.createElement("span");
      detail.className = "day-value";
      detail.textContent = value;
      cell.append(detail);
    }
    const accessibleValue = Array.isArray(value) ? value.map((entry) => entry.ariaLabel || entry.label).join("、") : value;
    cell.setAttribute("aria-label", `${dateLabel.format(date)}${accessibleValue ? `、${accessibleValue}` : ""}`);
    cell.addEventListener("click", () => onSelect(key, date));
    calendar.append(cell);
  }
  if (previousMonthKey && previousMonthKey !== monthKey) animateCalendarMonth(calendar);
}
function calendarValue(mode, key) {
  if (mode === "expense") {
    const expenses = Array.isArray(state.expenses[key]) ? state.expenses[key] : [];
    const total = expenses.reduce((sum, expense) => sum + Number(expense.amount || 0), 0);
    return total ? formatMoney(total) : "";
  }
  const shift = state.shifts[key];
  return shift ? `${shift.start}-${shift.end}` : "";
}

const app = {
  $,
  state,
  view,
  CATEGORIES,
  money,
  dateLabel,
  emptyBudget,
  dateKey,
  parseDate,
  formatMoney,
  formatHours,
  saveState,
  changeMonth,
  monthPrefix,
  status,
  requestJson,
  getCurrentUserId:() => currentUser?.id,
  onExpenseOwnerChanged:showExpiredSession,
  getCurrentUserDisplayName:() => currentUser?.displayName,
  postJson,
  QrScanner,
  qrcode,
  makeId,
  bindTimeInput,
  renderMonthCalendar,
  animateCalendarDetails,
};

const shift = initShift(app);
const budget = initBudget(app);
const shared = initShared(app);
app.shared = shared;
const calendar = initCalendar(app);

app.personalSyncReady = false;
let personalSync = null;
app.scheduleBudget = budget.schedule;
app.refreshRestoredShifts = () => {
  $("hourly").value = state.hourly;
  shift.renderForm();
  shift.renderCalendar();
  shift.renderSummary();
};
let profile = null;
let notificationCenter = null;
let homeCards = null;

let activeMoneyView = "budget";
let currentShiftFocusMode = "shift";
let isRestoringHistory = false;

function setMoneyView(viewName, { focusMode = currentShiftFocusMode } = {}) {
  if (!activateMoneyView(document,viewName,{onBudget:()=>budget.open(),onShift:()=>{shift.renderCalendar();shift.renderForm();shift.renderSummary();}})) return;
  activeMoneyView = viewName;
  const shiftPage = $("page-shift");
  if (shiftPage && viewName === "shift") {
    currentShiftFocusMode = focusMode || "shift";
    shiftPage.dataset.focusMode = currentShiftFocusMode;
    const isSalaryOnly = currentShiftFocusMode === "salary";
    const shiftCalendarCard = $("shift-calendar-card");
    const shiftEntryCard = $("shift-entry-card");
    const salarySummaryCard = $("salary-summary-card");
    const salaryShiftListCard = $("salary-shift-list-card");
    const salaryHourlyCard = $("salary-hourly-card");
    if (shiftCalendarCard) shiftCalendarCard.hidden = isSalaryOnly;
    if (shiftEntryCard) shiftEntryCard.hidden = isSalaryOnly;
    if (salarySummaryCard) salarySummaryCard.hidden = !isSalaryOnly;
    if (salaryShiftListCard) salaryShiftListCard.hidden = !isSalaryOnly;
    if (salaryHourlyCard) salaryHourlyCard.hidden = !isSalaryOnly;
    document.querySelectorAll("[data-shift-focus]").forEach((button) => {
      const selected = button.dataset.shiftFocus === currentShiftFocusMode;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    $("shift-page-title").textContent = isSalaryOnly ? "給与" : "シフト";
    $("shift-page-subtitle").textContent = isSalaryOnly
      ? "シフトと時給から予想給料を自動計算"
      : "勤務予定とシフト管理";
  }
}

function pushViewHistory(stateObj, { replace = false } = {}) {
  if (isRestoringHistory) return;
  try {
    if (replace) {
      window.history.replaceState(stateObj, "", window.location.href);
    } else {
      window.history.pushState(stateObj, "", window.location.href);
    }
  } catch { /* Ignore history errors in restricted environments */ }
}

function setActivePage(pageName, { hideHomeStage = false, focusMode = currentShiftFocusMode, recordHistory = true, replaceHistory = false } = {}) {
  const isHomeView = pageName === "my" && !hideHomeStage;
  if (!activateMainPage(document,pageName,{
    onPlan:()=>{
      if (!isHomeView) {
        calendar.render();
        void personalSync?.sync();
      }
    },
    onMoney:()=>setMoneyView(activeMoneyView, { focusMode }),
    onProfile:()=>void profile?.refresh(),
    onSettings:()=>renderSettingsSyncState(),
  })) return;
  const homeSection = $("home-four-card-section");
  const calendarSection = $("page-calendar");
  const backFromCalendar = $("back-to-home-from-calendar");
  if (isHomeView) {
    if (homeSection) homeSection.hidden = false;
    if (calendarSection) calendarSection.hidden = true;
    if (backFromCalendar) backFromCalendar.hidden = true;
    document.body.dataset.homeActive = "true";
    homeCards?.start({ resetLocks: true });
  } else {
    if (homeSection) homeSection.hidden = true;
    if (calendarSection) calendarSection.hidden = pageName !== "my";
    if (backFromCalendar) backFromCalendar.hidden = pageName !== "my";
    document.body.dataset.homeActive = "false";
    homeCards?.stop();
  }
  updateNavIndicator(document);
  if (recordHistory) {
    pushViewHistory(
      { daysyncView: isHomeView ? "home" : pageName, moneyView: activeMoneyView, focusMode: currentShiftFocusMode },
      { replace: replaceHistory }
    );
  }
  window.scrollTo({ top:0, behavior:"instant" });
}

function handleHomeCardSelect(cardId) {
  homeCards?.stop();
  if (cardId === "personal") {
    setActivePage("my", { hideHomeStage: true });
    return;
  }
  if (cardId === "shared") {
    setActivePage("group");
    return;
  }
  if (cardId === "shift") {
    activeMoneyView = "shift";
    currentShiftFocusMode = "shift";
    setActivePage("money", { focusMode: "shift" });
    return;
  }
  if (cardId === "budget") {
    activeMoneyView = "budget";
    setActivePage("money");
  }
}

function authError(message = "") {
  $("auth-error").textContent = message;
  $("auth-error").hidden = !message;
}
function showAuth(mode = "login") {
  document.body.classList.add("auth-mode");
  $("auth-shell").hidden = false;
  $("app-root").hidden = true;
  document.querySelector(".page-nav").hidden = true;
  $("auth-loading").hidden = true;
  $("login-form").hidden = mode !== "login";
  $("register-form").hidden = mode !== "register";
  $("auth-notice").hidden = true;
  authError();
}
function showExpiredSession() {
  window.dispatchEvent(new Event("daysync:logout"));
  currentUser = null;
  activeStorageKey = null;
  setTheme("system");
  showAuth();
  authError("ログインの有効期限が切れました。再度ログインしてください。");
}
async function confirmSession() {
  try {
    await requestJson("/api/auth/me", { method:"GET" });
  } catch (error) {
    if (error.status === 401) showExpiredSession();
  }
}

async function importLegacy() {
  const error = $("legacy-error");
  error.hidden = true;
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) throw new Error("引き継ぐデータが見つかりません。");
    const legacy = JSON.parse(raw);
    const importedState = loadState(LEGACY_STORAGE_KEY);
    app.personalSync?.archiveLegacy(importedState.events);
    const groups = Array.isArray(legacy.groups) ? legacy.groups : (legacy.shared?.groupId ? [legacy.shared] : []);
    for (const group of groups) {
      if (group.groupId && group.memberId && group.memberToken) {
        await requestJson("/api/groups/claim", { payload:{ groupId:group.groupId, memberId:group.memberId, memberToken:group.memberToken } });
      }
    }
    const expectedExpenses = state.expenses;
    Object.assign(state, mergeLegacyNonEventState(state, importedState));
    state.groups = (await requestJson("/api/groups/mine", { payload:{} })).groups || [];
    try { saveState({writeExpenses:true,expectedExpenses}); }
    catch (error) { state.expenses = expectedExpenses; throw error; }
    for (const group of groups) delete group.memberToken;
    if (legacy.shared) delete legacy.shared.memberToken;
    localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(legacy));
    if (currentUser) localStorage.setItem("daysync-legacy-imported-" + currentUser.id, "1");
    location.reload();
  } catch (importError) {
    error.textContent = `引き継ぎできませんでした。${importError.message}`;
    error.hidden = false;
  }
}

async function startApp(user) {
  currentUser = user;
  try { localStorage.setItem("daysync-session-owner", user.id); } catch { /* API responses still verify the owner. */ }
  syncStorageWarning = "";
  syncStatusMessage = "";
  activeStorageKey = userStorageKey(user.id);
  const alreadySaved = localStorage.getItem(activeStorageKey) !== null;
  Object.assign(state, loadState(activeStorageKey));
  const syncUserId = user.id;
  personalSync = createPersonalSync({ storage:localStorage, key:activeStorageKey, state, requestJson,
    isCurrent:() => currentUser?.id === syncUserId,
    onDataChange:() => window.dispatchEvent(new Event("daysync:availability-changed")),
    onChange:() => {
      try {
        saveState();
        if (syncStorageWarning) { syncStorageWarning = ""; updatePersonalSyncStatus(personalSync?.status() || syncStatusMessage); }
      } catch {
        syncStorageWarning = "端末の保存領域が不足しています。バックアップを保存し、空き容量を確認してください。";
        updatePersonalSyncStatus(syncStatusMessage);
      }
      calendar.render();
    },
    onStatus:(message, conflicts) => {
      updatePersonalSyncStatus(message);
      if(message.startsWith("同期完了")) void shared.refreshPersonal();
      const list = $("personal-sync-conflicts"); list.replaceChildren();
      for (const conflict of conflicts) {
        const item = document.createElement("div"); item.className = "sync-conflict";
        const text = document.createElement("p");
        text.textContent = `端末の変更：${conflict.action === "delete" ? "削除" : `${conflict.event.date} ${conflict.event.title}`} ／ サーバー：${conflict.remote?.deleted ? "削除済み" : conflict.remote ? `${conflict.remote.date} ${conflict.remote.title}` : "予定なし"}`;
        item.append(text);
        const choices = [["サーバーの内容を使う", "server"]];
        if(conflict.event) choices.push(["端末の変更を別の予定として保存", "copy"]);
        else if(conflict.remote && !conflict.remote.deleted) choices.push(["最新の予定を削除する", "delete"]);
        for(const [label,choice] of choices) {
          const button = document.createElement("button");button.type = "button";button.className = "action-button";button.textContent = label;
          button.addEventListener("click",()=> {if(window.confirm(`${label}。よろしいですか？`)) personalSync.resolve(conflict.operationId,choice);});
          item.append(button);
        }
        list.append(item);
      }
    },
  });
  let syncState = {active:false};
  app.personalSyncReady = false;
  try { syncState = await personalSync.initialize(); app.personalSync = personalSync; app.personalSyncReady = true; }
  catch(error) {
    updatePersonalSyncStatus(`同期状態を確認できません。端末内の予定は変更していません。${error.message}`);
    app.personalSync = personalSync;
    app.personalSyncReady = false;
  }
  updatePersonalSyncChoice(user.id, syncState.active);
  setTheme(state.theme);
  state.groups = (await requestJson("/api/groups/mine", { payload:{} })).groups || [];
  $("account-name").textContent = user.displayName;
  $("account-icon").textContent = "🌿";
  try {
    const { profile:headerProfile } = await requestJson("/api/profile", { method:"GET" });
    $("account-icon").textContent = headerProfile.profileIcon || "🌿";
  } catch { /* The account button remains available if profile loading fails. */ }
  document.body.classList.remove("auth-mode");
  $("auth-shell").hidden = true;
  $("app-root").hidden = false;
  document.querySelector(".page-nav").hidden = false;
  observeNavIndicator(document);
  const pageNav = document.querySelector(".page-nav");
  pageNav?.addEventListener("pointerenter", () => homeCards?.stop(), { passive: true });
  pageNav?.addEventListener("mousemove", () => homeCards?.stop(), { passive: true });
  pageNav?.addEventListener("pointerleave", () => {
    if (document.body.dataset.homeActive === "true") homeCards?.start();
  }, { passive: true });
  document.querySelectorAll(".nav-button").forEach((button) => {
    button.addEventListener("pointerdown", () => homeCards?.stop(), { passive: true });
    button.addEventListener("mousedown", () => homeCards?.stop(), { passive: true });
    button.addEventListener("touchstart", () => homeCards?.stop(), { passive: true });
    button.addEventListener("click", () => {
      if (button.dataset.page === "my") {
        setActivePage("my", { hideHomeStage: true });
      } else {
        setActivePage(button.dataset.page);
      }
    });
  });
  document.querySelector(".site-title")?.addEventListener("click", () => setActivePage("my"));
  document.querySelectorAll("[data-money-view]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextView = button.dataset.moneyView;
      const changed = activeMoneyView !== nextView;
      setMoneyView(nextView);
      if (changed) {
        pushViewHistory({ daysyncView: "money", moneyView: activeMoneyView, focusMode: currentShiftFocusMode });
      }
    });
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft","ArrowRight","Home","End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? "budget" : event.key === "End" ? "shift" : activeMoneyView === "budget" ? "shift" : "budget";
      const changed = activeMoneyView !== next;
      setMoneyView(next);
      if (changed) {
        pushViewHistory({ daysyncView: "money", moneyView: activeMoneyView, focusMode: currentShiftFocusMode });
      }
      $(next === "budget" ? "money-tab-budget" : "money-tab-shift").focus();
    });
  });
  document.querySelectorAll("[data-shift-focus]").forEach((button) => {
    button.addEventListener("click", () => {
      const nextFocus = button.dataset.shiftFocus;
      const changed = currentShiftFocusMode !== nextFocus || activeMoneyView !== "shift";
      setMoneyView("shift", { focusMode: nextFocus });
      if (changed) {
        pushViewHistory({ daysyncView: "money", moneyView: "shift", focusMode: currentShiftFocusMode });
      }
    });
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const nextFocus = event.key === "Home" ? "shift" : event.key === "End" ? "salary" : currentShiftFocusMode === "shift" ? "salary" : "shift";
      const changed = currentShiftFocusMode !== nextFocus;
      setMoneyView("shift", { focusMode: nextFocus });
      if (changed) {
        pushViewHistory({ daysyncView: "money", moneyView: "shift", focusMode: currentShiftFocusMode });
      }
      $(nextFocus === "shift" ? "shift-mode-tab-shift" : "shift-mode-tab-salary")?.focus();
    });
  });
  shift.init();
  budget.init();
  budget.startSession(user.id);
  shared.init();
  calendar.init();
  if (!homeCards) {
    homeCards = initHomeCards({ document, window, onSelectCard: handleHomeCardSelect });
    $("back-to-home-from-calendar").addEventListener("click", () => setActivePage("my"));
    $("back-to-home-from-group").addEventListener("click", () => setActivePage("my"));
    $("back-to-home-from-shift").addEventListener("click", () => setActivePage("my"));
    $("back-to-home-from-budget").addEventListener("click", () => setActivePage("my"));
    $("back-to-home-from-profile").addEventListener("click", () => setActivePage("my"));
    $("back-to-home-from-settings").addEventListener("click", () => setActivePage("my"));
    window.addEventListener("popstate", (event) => {
      const stateData = event.state;
      isRestoringHistory = true;
      try {
        if (!stateData || stateData.daysyncView === "home") {
          setActivePage("my", { hideHomeStage: false, recordHistory: false });
        } else if (stateData.daysyncView === "my") {
          setActivePage("my", { hideHomeStage: true, recordHistory: false });
        } else if (stateData.daysyncView === "money") {
          activeMoneyView = stateData.moneyView || "budget";
          currentShiftFocusMode = stateData.focusMode || "shift";
          setActivePage("money", { focusMode: currentShiftFocusMode, recordHistory: false });
        } else if (["group", "profile", "settings"].includes(stateData.daysyncView)) {
          setActivePage(stateData.daysyncView, { recordHistory: false });
        } else {
          setActivePage("my", { hideHomeStage: false, recordHistory: false });
        }
      } finally {
        isRestoringHistory = false;
      }
    });
  }
  if (!notificationCenter) notificationCenter = initNotificationCenter({ requestJson });
  notificationCenter.start();
  if(syncState.active) void personalSync?.sync();
  if (!profile) profile = initProfile({
    requestJson,
    onNameChange:(name, icon) => {
      currentUser.displayName = name;
      $("account-name").textContent = name;
      $("account-icon").textContent = icon || "🌿";
    },
    onLogout:() => {
      try { localStorage.removeItem("daysync-session-owner"); } catch { /* Session revocation is handled by the API. */ }
      window.dispatchEvent(new Event("daysync:logout"));
      notificationCenter?.stop();
      currentUser = null;
      activeStorageKey = null;
      setTheme("system");
      Object.assign(state, emptyState());
      $("app-root").hidden = true;
      document.querySelector(".page-nav").hidden = true;
      location.reload();
    },
  });
  shift.calculateWage();
  const dismissKey = `daysync-legacy-dismissed-${user.id}`;
  const importedLegacy = localStorage.getItem("daysync-legacy-imported-" + user.id) === "1";
  const newSyncMetadata = localStorage.getItem(`${activeStorageKey}-personal-sync-v2`) !== null;
  const canTransferLegacy = !alreadySaved || (newSyncMetadata && !importedLegacy);
  $("legacy-import").hidden = !canTransferLegacy || !localStorage.getItem(LEGACY_STORAGE_KEY) || localStorage.getItem(dismissKey) === "1";
  $("import-legacy").addEventListener("click", () => void importLegacy());
  $("dismiss-legacy").addEventListener("click", () => { localStorage.setItem(dismissKey, "1"); $("legacy-import").hidden = true; });
  setActivePage("my", { replaceHistory: true });
  const inviteFromUrl = new URLSearchParams(window.location.search).get("invite");
  const notificationParams = new URLSearchParams(window.location.search);
  const reminderKind = notificationParams.get("reminder");
  const reminderDate = notificationParams.get("date");
  const reminderEventId = notificationParams.get("eventId");
  const notificationWishId = notificationParams.get("wishId");
  const notificationScheduleId = notificationParams.get('scheduleId');
  if (inviteFromUrl?.trim()) {
    $("group-invite-code").value = inviteFromUrl.trim().slice(0, 40);
    setActivePage("group");
    shared.openGroupAddDialog("join");
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("invite");
    window.history.replaceState(window.history.state, "", cleanUrl);
    $("group-invite-code").focus({ preventScroll:true });
  } else if (reminderKind === "personal" && /^\d{4}-\d{2}-\d{2}$/.test(reminderDate || "")) {
    view.agendaDate = reminderDate;
    view.agendaMonth = new Date(Number(reminderDate.slice(0, 4)), Number(reminderDate.slice(5, 7)) - 1, 1);
    view.reminderEventId = reminderEventId;
    setActivePage("my", { hideHomeStage: true });
    calendar.render();
    const cleanUrl = new URL(window.location.href);
    for (const key of ["reminder", "date", "eventId"]) cleanUrl.searchParams.delete(key);
    window.history.replaceState(window.history.state, "", cleanUrl);
  } else {
    const groupFromUrl = notificationParams.get("group");
    if (groupFromUrl && state.groups.some((group) => group.groupId === groupFromUrl)) {
      setActivePage("group");
      shared.openCalendar(groupFromUrl, { date:reminderDate,
        eventId:reminderKind === "shared" ? reminderEventId : null, wishId:notificationWishId,
        scheduleId:notificationScheduleId });
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("group");
      cleanUrl.searchParams.delete("reminder");
      cleanUrl.searchParams.delete("date");
      cleanUrl.searchParams.delete("eventId");
      cleanUrl.searchParams.delete("wishId");
      cleanUrl.searchParams.delete('scheduleId');
      window.history.replaceState(window.history.state, "", cleanUrl);
    }
  }
}

function updatePersonalSyncChoice(userId, active) {
  syncChoiceActive = Boolean(active);
  const gate = $("personal-sync-consent");
  const deferred = $("personal-sync-deferred");
  const management = $("personal-sync-management");
  const controls = $("personal-sync-controls");
  if (active) {
    gate.hidden = true; deferred.hidden = true; management.hidden = false; controls.hidden = false;
    $("personal-backup-archive-option").hidden = false;
    $("personal-backup-help").hidden = false;
    renderSettingsSyncState();
    return;
  }
  management.hidden = true;
  controls.hidden = true;
  $("personal-backup-archive-option").hidden = true;
  $("personal-backup-help").hidden = true;
  const declined = localStorage.getItem("daysync-personal-sync-deferred-" + userId) === "1";
  gate.hidden = declined; deferred.hidden = !declined;
  renderSettingsSyncState();
}

$("account-open").addEventListener("click", () => setActivePage("profile"));
$("settings-open").addEventListener("click", () => setActivePage("settings"));
async function beginPersonalSync(button) {
  if (!personalSync) return;
  $("personal-sync-consent").hidden = false;
  $("personal-sync-deferred").hidden = true;
  button.disabled = true;
  $("personal-sync-choice-status").hidden = false;
  $("personal-sync-choice-status").textContent = "端末内の旧予定はバックアップに保管し、新しい同期を準備しています…";
  try {
    await personalSync.startFresh();
    if (currentUser) localStorage.removeItem("daysync-personal-sync-deferred-" + currentUser.id);
    updatePersonalSyncChoice(currentUser?.id, true);
    updatePersonalSyncStatus(personalSync.status() || "同期完了");
    void shared.refreshPersonal();
  } catch(error) {
    $("personal-sync-choice-status").textContent = `同期を開始できませんでした。端末内の予定は保管されています。${error.message}`;
    button.disabled = false;
  }
}
$("personal-sync-start").addEventListener("click", () => void beginPersonalSync($("personal-sync-start")));
$("personal-sync-start-deferred").addEventListener("click", () => void beginPersonalSync($("personal-sync-start-deferred")));
$("personal-sync-later").addEventListener("click", () => {
  if (currentUser) localStorage.setItem("daysync-personal-sync-deferred-" + currentUser.id, "1");
  updatePersonalSyncChoice(currentUser?.id, false);
  $("personal-sync-choice-status").textContent = "同期は開始していません。端末内の旧予定とグループ表示は変更していません。";
  $("personal-sync-choice-status").hidden = false;
});
$("personal-sync-retry").addEventListener("click", () => void personalSync?.sync());
$("personal-backup-export").addEventListener("click", () => {
  const backup = personalSync?.backup(); if(!backup) return;
  const url = URL.createObjectURL(new Blob([backup],{type:"application/json"}));
  const link = document.createElement("a");link.href=url;link.download="daysync-personal-backup.json";link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
});
$("personal-backup-import-trigger").addEventListener("click", () => $("personal-backup-import-file").click());
$("personal-backup-import-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  const result = $("personal-backup-import-status");
  if (!file) return;
  result.hidden = false;
  result.className = "status";
  try {
    if (file.size > 10 * 1024 * 1024) throw new Error("ファイルが大きすぎます。10MB以下のJSONバックアップを選んでください。");
    if (!app.personalSync?.isActive?.()) throw new Error("先に新しいカレンダー同期を開始してください。元のデータは変更されていません。");
    const includeArchive = $("personal-backup-import-archive").checked;
    $("personal-backup-import-archive").checked = false;
    const { events, count } = parsePersonalBackup(await file.text(), { includeArchive });
    if (!window.confirm(`${count}件の予定を現在の同期カレンダーに復元します。グループには時間帯と「予定あり」のみが表示されます。続けますか？`)) return;
    app.personalSync.restore(events);
    result.textContent = `${count}件の復元を受け付けました。端末のバックアップも保持しています。同期します…`;
    await app.personalSync.sync();
    result.textContent = `${count}件のバックアップを同期カレンダーに統合しました。元のバックアップは端末に保持されています。`;
  } catch (error) {
    result.className = "status error";
    result.textContent = `取り込めませんでした。${error.message}`;
  } finally {
    event.target.value = "";
  }
});
document.addEventListener("visibilitychange",()=> {if(!document.hidden && currentUser) void personalSync?.sync();});
window.addEventListener("storage", event => {
  if (event.key === "daysync-session-owner" && currentUser && event.newValue !== currentUser.id) showExpiredSession();
  if (activeStorageKey && event.key === activeStorageKey && event.newValue !== null) {
    const stored = loadState(activeStorageKey).expenses;
    if (JSON.stringify(stored)!==JSON.stringify(state.expenses)) {
      state.expenses = stored;
      if (!$("page-money").hidden && !$("page-budget").hidden) budget.refresh();
    }
  }
});
window.addEventListener("online",()=> {if(currentUser) void personalSync?.sync();});
window.addEventListener("focus",()=> {if(currentUser) void personalSync?.sync();});
setInterval(()=> {if(!document.hidden && currentUser) void personalSync?.sync();},60000);
initTheme((theme) => {
  if (!activeStorageKey) return;
  state.theme = theme;
  saveState();
});

$("show-register").addEventListener("click", () => showAuth("register"));
$("show-login").addEventListener("click", () => showAuth("login"));
$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  authError();
  const button = $("login-form").querySelector("button[type=submit]");
  button.disabled = true;
  try {
    await requestJson("/api/auth/login", { payload:{ email:$("login-email").value, password:$("login-password").value } });
    location.reload();
  } catch (error) { authError(error.message); button.disabled = false; }
});
$("register-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  authError();
  if ($("register-password").value !== $("register-confirm").value) return authError("確認用パスワードが一致しません。");
  const button = $("register-form").querySelector("button[type=submit]");
  button.disabled = true;
  try {
    await requestJson("/api/auth/register", { payload:{ displayName:$("register-name").value, email:$("register-email").value, password:$("register-password").value, passwordConfirm:$("register-confirm").value } });
    location.reload();
  } catch (error) { authError(error.message); button.disabled = false; }
});
requestJson("/api/auth/me", { method:"GET" })
  .then(({ user }) => startApp(user))
  .catch((error) => { showAuth(); if (error.status !== 401) authError(`ログイン状態を確認できませんでした。${error.message}`); });
