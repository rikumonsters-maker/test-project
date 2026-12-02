import { EXPENSE_CATEGORIES, expenseBreakdown, expenseTrend, incomeForecast, shiftIncomeForMonth } from "./budget-charts.mjs";
import { initFormDialog } from "./form-dialog.mjs";
import { initFinancePanel } from "./finance-panel.mjs";

export function initBudget(app) {
  const { $, state, view, formatMoney, changeMonth, status, postJson, renderMonthCalendar, makeId } = app;
  const expenseTotal = (expenses) => expenses.reduce((total, expense) => total + Number(expense?.amount || 0), 0);
  const chartColors = ["#16876a", "#4379c0", "#a15bb0", "#d48635", "#c95874", "#789042", "#747e8a"];
  const svgNS = "http://www.w3.org/2000/svg";
  const categoryBreakdownPreferenceKey = "daysync-expense-category-list";
  const expenseTrendPreferenceKey = "daysync-expense-trend";
  let selectedCategory = null;
  let expenseDialog = null;
  let finance = null;
  let editingVersion = 0;
  let editingExpense = null;
  const expenseMap = () => finance?.sync.visibleExpenses() ?? state.expenses;
  const entriesForDate = (expenses,date) => Array.isArray(expenses[date]) ? expenses[date] : [];
  const monthKey = month => `${month.getFullYear()}-${String(month.getMonth()+1).padStart(2,'0')}`;
  const allowZero = key => !finance || finance.sync.canShowZero(key);
  const completeView = () => !finance || finance.sync.hasCompleteView();
  const amountText = (value,key) => value ? `${formatMoney(value)}${completeView() ? '' : '（一部）'}`
    : allowZero(key) ? formatMoney(0) : '未取得';

  function setDisclosureExpanded(toggleId, contentId, preferenceKey, label, expanded, persist = false) {
    const toggle = $(toggleId);
    const content = $(contentId);
    if (!toggle || !content) return;
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.setAttribute("aria-label", `${label}を${expanded ? "折りたたむ" : "展開"}`);
    toggle.textContent = expanded ? "−" : "＋";
    content.classList.toggle("is-open", expanded);
    content.setAttribute("aria-hidden", String(!expanded));
    content.inert = !expanded;
    if (persist) {
      try { localStorage.setItem(preferenceKey, expanded ? "open" : "closed"); }
      catch { /* The disclosure still works when browser storage is unavailable. */ }
    }
  }

  function initDisclosure(toggleId, contentId, preferenceKey, label) {
    const toggle = $(toggleId);
    if (!toggle) return;
    let expanded = false;
    try { expanded = localStorage.getItem(preferenceKey) === "open"; }
    catch { /* Keep the default collapsed when browser storage is unavailable. */ }
    setDisclosureExpanded(toggleId, contentId, preferenceKey, label, expanded);
    toggle.addEventListener("click", () => {
      setDisclosureExpanded(toggleId, contentId, preferenceKey, label, toggle.getAttribute("aria-expanded") !== "true", true);
    });
  }

  function initChartDisclosures() {
    initDisclosure("expense-category-toggle", "expense-category-content", categoryBreakdownPreferenceKey, "カテゴリ別の記録");
    initDisclosure("expense-trend-toggle", "expense-trend-content", expenseTrendPreferenceKey, "直近6か月の支出");
  }

  function renderCharts() {
    if (!$('expense-donut') || $('page-budget')?.hidden || $('page-money')?.hidden || $('app-root')?.hidden) return;
    const expenses = expenseMap();
    const { amounts, total, count } = expenseBreakdown(expenses, view.budgetMonth);
    const month = monthKey(view.budgetMonth);
    const known = completeView() && (total > 0 || allowZero(month));
    const donut = $('expense-donut');
    donut.replaceChildren();
    donut.setAttribute('aria-label', `${view.budgetMonth.getMonth()+1}月の記録済み支出 ${amountText(total,month)}`);
    const track = document.createElementNS(svgNS, 'circle');
    track.setAttribute('cx','64'); track.setAttribute('cy','64'); track.setAttribute('r','46');
    track.setAttribute('fill','none'); track.setAttribute('stroke','var(--line)'); track.setAttribute('stroke-width','19');
    donut.append(track);
    let offset = 0;
    EXPENSE_CATEGORIES.forEach((category, index) => {
      const amount = amounts[category];
      if (!amount || !total) return;
      const segment = document.createElementNS(svgNS, 'circle');
      segment.setAttribute('cx','64'); segment.setAttribute('cy','64'); segment.setAttribute('r','46');
      segment.setAttribute('fill','none'); segment.setAttribute('stroke',chartColors[index]); segment.setAttribute('stroke-width','19');
      segment.setAttribute('stroke-dasharray',`${amount / total * 100} ${100 - amount / total * 100}`);
      segment.setAttribute('stroke-dashoffset',String(-offset));
      segment.setAttribute('pathLength','100'); segment.setAttribute('transform','rotate(-90 64 64)');
      donut.append(segment); offset += amount / total * 100;
    });
    $('expense-donut-total').textContent = amountText(total,month);
    const list = $('expense-category-chart-list'); list.replaceChildren();
    EXPENSE_CATEGORIES.forEach((category,index) => {
      const item = document.createElement('li');
      const button = document.createElement('button'); button.type='button'; button.className='chart-category interactive-card';
      button.setAttribute('aria-pressed',String(selectedCategory===category));
      const label = document.createElement('span'); label.className='chart-category-name';
      const swatch = document.createElement('i'); swatch.className='chart-swatch'; swatch.style.backgroundColor=chartColors[index]; swatch.setAttribute('aria-hidden','true');
      label.append(swatch,document.createTextNode(category));
      const value = document.createElement('strong'); value.textContent=known
        ? `${formatMoney(amounts[category])} · ${total ? (amounts[category]/total*100).toFixed(1) : '0.0'}%` : '未取得';
      button.append(label,value);
      button.addEventListener('click',()=>{selectedCategory=category; list.querySelectorAll('button').forEach(node=>node.setAttribute('aria-pressed',String(node===button)));});
      item.append(button); list.append(item);
    });
    $('expense-chart-empty').hidden = count > 0 || !known;
    const trend = expenseTrend(expenses,view.budgetMonth);
    const max = Math.max(1,...trend.map(entry=>entry.total));
    const bars = $('expense-trend-bars'); bars.replaceChildren();
    for (const entry of trend) {
      const item = document.createElement('li'); item.className='chart-month';
      const label = document.createElement('span'); label.className='chart-month-label'; label.textContent=`${entry.month.getFullYear()}年${entry.month.getMonth()+1}月`;
      const bar = document.createElement('span'); bar.className='chart-month-bar';
      const fill = document.createElement('span'); fill.className='chart-month-fill'; fill.style.width=`${entry.total/max*100}%`; bar.append(fill);
      const value = document.createElement('strong'); value.textContent=entry.count ? amountText(entry.total,monthKey(entry.month))
        : allowZero(monthKey(entry.month)) ? '記録なし' : '未取得';
      item.append(label,bar,value); bars.append(item);
    }
    const income = incomeForecast(state,view.budgetMonth);
    const comparison = $('expense-income-comparison');
    const forecast = $('expense-income-forecast');
    forecast.textContent=income===null ? '未設定' : formatMoney(income);
    $('expense-income-spent').textContent=amountText(total,month);
    const denominator=Math.max(1,income||0,total);
    $('expense-income-bar').style.width=`${income===null?0:income/denominator*100}%`;
    $('expense-spent-bar').style.width=`${total/denominator*100}%`;
    comparison.hidden = income===null || !known;
    $('expense-income-note').textContent = income===null
      ? '表示月の収入見込みを比較できません。過去月の収入実績は保存していません。'
      : '収入は見込み額、支出は記録済みの金額です。固定費の設定額と貯金目標は支出に加えていません。';
  }

  function renderCalendar() {
    if (state.incomeMode === 'auto' && $('income')) {
      const estimate=shiftIncomeForMonth(state.shifts,state.hourly,view.budgetMonth);
      $('income').value=estimate===null?'':String(Math.round(estimate));
    }
    $("expense-month-total-label").textContent = `${view.budgetMonth.getMonth() + 1}月の支出合計`;
    const expenses = expenseMap();
    $("expense-month-total").textContent = amountText(expenseBreakdown(expenses,view.budgetMonth).total,monthKey(view.budgetMonth));
    renderMonthCalendar({
      calendarId:"expense-calendar",
      month:view.budgetMonth,
      selectedDate:view.expenseDate,
      mode:"expense",
      getEntries:key => {
        const total = expenseTotal(entriesForDate(expenses,key));
        return total ? formatMoney(total) : '';
      },
      onSelect:(key, date) => {
        view.expenseDate = key;
        if (date.getMonth() !== view.budgetMonth.getMonth() || date.getFullYear() !== view.budgetMonth.getFullYear()) {
          view.budgetMonth = new Date(date.getFullYear(), date.getMonth(), 1);
        }
        resetExpenseForm();
        renderCalendar(); renderDay(); schedule();
      },
    });
  }
  function renderDay() {
    const expenses = entriesForDate(expenseMap(),view.expenseDate).filter(Boolean);
    $("expense-date").textContent = app.dateLabel.format(app.parseDate(view.expenseDate));
    $("expense-form-date").textContent = `登録日：${app.dateLabel.format(app.parseDate(view.expenseDate))}`;
    $("expense-day-total").textContent = amountText(expenseTotal(expenses),view.expenseDate);
    const list = $("expense-list");
    list.replaceChildren();
    if (!expenses.length) {
      const empty = document.createElement("li");
      empty.className = "empty-state";
      empty.textContent = allowZero(view.expenseDate) ? "この日の支出はありません。" : "この日の支出は未取得です。";
      list.append(empty);
      return;
    }
    for (const expense of expenses) {
      const row = document.createElement("li");
      row.className = "expense-item";
      const main = document.createElement("div");
      main.className = "expense-main";
      const note = document.createElement("span");
      note.className = "expense-note";
      note.textContent = expense.note || expense.category;
      const category = document.createElement("span");
      category.className = "expense-category";
      category.textContent = expense.category;
      const amount = document.createElement("span");
      amount.className = "expense-amount";
      amount.textContent = formatMoney(expense.amount);
      const actions = document.createElement("div");
      actions.className = "expense-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.textContent = "編集";
      edit.setAttribute("aria-label", `${expense.note || expense.category}を編集`);
      edit.addEventListener("click", () => editExpense(expense, edit));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "delete-expense";
      remove.textContent = "削除";
      remove.setAttribute("aria-label", `${expense.note || expense.category}を削除`);
      remove.addEventListener("click", () => void deleteExpense(expense));
      main.append(note, category);
      actions.append(edit, remove);
      row.append(main, amount, actions);
      list.append(row);
    }
  }
  function editExpense(expense, trigger) {
    view.editingExpenseId = expense.id;
    editingVersion = expense.version ?? 0;
    editingExpense = JSON.stringify(expense);
    $("expense-amount").value = expense.amount;
    $("expense-category").value = expense.category;
    $("expense-note").value = expense.note || "";
    $("save-expense").textContent = "変更を保存";
    $("expense-form-title").textContent = "支出を編集";
    $("cancel-expense-edit").hidden = false;
    $("expense-form-error").hidden = true;
    expenseDialog.open({ trigger, focus:$('expense-amount') });
  }
  function resetExpenseForm() {
    view.editingExpenseId = null;
    editingVersion = 0;
    editingExpense = null;
    $("expense-form").reset();
    $("expense-category").value = app.CATEGORIES[0];
    $("save-expense").textContent = "支出を追加";
    $("expense-form-title").textContent = "支出を追加";
    $("cancel-expense-edit").hidden = true;
    $("expense-form-error").hidden = true;
    $("expense-form-error").textContent = "";
    $("expense-form-date").textContent = `登録日：${app.dateLabel.format(app.parseDate(view.expenseDate))}`;
  }
  async function submitExpense(event) {
    event.preventDefault();
    const amount = Number($("expense-amount").value);
    const category = $("expense-category").value;
    const note = $("expense-note").value.trim();
    const error = $("expense-form-error");
    error.hidden = true;
    if (!Number.isSafeInteger(amount) || amount < 1 || !app.CATEGORIES.includes(category)) {
      error.textContent = "金額とカテゴリを確認してください。";
      error.hidden = false;
      return;
    }
    const session = finance;
    const id = view.editingExpenseId || makeId();
    const date = view.expenseDate;
    if (finance && (editingVersion || finance.sync.isKnownId(id) ||
        (!view.editingExpenseId && finance.sync.isActive()))) {
      const button = $('save-expense');
      if (button.disabled) return;
      button.disabled = true;
      try {
        await finance.sync.write(id,{date,amount,category,note},editingVersion);
        if (finance === session) expenseDialog?.close({ force:true });
      } catch (cause) {
        if (finance === session) { error.textContent = cause.message; error.hidden = false; }
      } finally { button.disabled = false; }
      return;
    }
    if (finance?.sync.status().waitingMigration) {
      error.textContent = '取り込みが終わってから端末の明細を変更してください。';
      error.hidden = false;
      return;
    }
    const previous = state.expenses;
    const savedDay = entriesForDate(previous,date);
    const expenses = [...savedDay];
    if (view.editingExpenseId) {
      const index = expenses.findIndex((expense) => expense.id === view.editingExpenseId);
      if (index < 0 || JSON.stringify(expenses[index])!==editingExpense) {
        error.textContent = "編集する支出が変更されました。一覧から開き直してください。";
        error.hidden = false;
        return;
      }
      expenses[index] = { ...expenses[index], amount, category, note };
    } else {
      expenses.push({ id, amount, category, note });
    }
    state.expenses = {...previous,[date]:expenses};
    try {
      app.saveState({writeExpenses:true,expectedExpenses:previous});
    } catch (cause) {
      state.expenses = previous;
      error.textContent = `支出を保存できませんでした。入力内容は保持されています。${cause.name==='Error' ? ' '+cause.message : ''}`;
      error.hidden = false;
      return;
    }
    resetExpenseForm(); renderCalendar(); renderDay(); renderCharts(); schedule(); expenseDialog?.close({ force:true });
  }
  async function deleteExpense(expense) {
    const {id,version} = expense;
    const session = finance;
    if (finance && (version || finance.sync.isKnownId(id))) {
      try { await finance.sync.write(id,null,version || 0); }
      catch (error) { if (finance === session) $('expense-write-error').textContent = error.message; }
      return;
    }
    if (finance?.sync.status().waitingMigration) {
      $('expense-write-error').textContent = '取り込みが終わってから端末の明細を変更してください。';
      return;
    }
    const previous = state.expenses;
    const rows = entriesForDate(previous,view.expenseDate);
    if (!rows.some(row=>row.id===id && JSON.stringify(row)===JSON.stringify(expense))) {
      $('expense-write-error').textContent = '支出が変更されました。一覧から確認してください。';
      return;
    }
    const remaining = rows.filter(row=>row.id!==id);
    state.expenses = {...previous};
    if (remaining.length) state.expenses[view.expenseDate] = remaining;
    else delete state.expenses[view.expenseDate];
    if (view.editingExpenseId === id) resetExpenseForm();
    try { app.saveState({writeExpenses:true,expectedExpenses:previous}); }
    catch {
      state.expenses = previous;
      $('expense-write-error').textContent = '支出を削除できませんでした。元の明細を保持しています。';
      return;
    }
    renderCalendar(); renderDay(); renderCharts(); schedule();
  }
  function budgetReady() {
    const income = incomeForecast(state,view.budgetMonth);
    return income !== null && $("fixed").value !== "" && $("saving").value !== "";
  }
  async function calculate() {
    const request = ++view.budgetRequest;
    const spent = expenseBreakdown(expenseMap(),view.budgetMonth).total;
    const month = monthKey(view.budgetMonth);
    $("expense-month-total-label").textContent = `${view.budgetMonth.getMonth() + 1}月の支出合計`;
    $("expense-month-total").textContent = amountText(spent,month);
    if (!completeView() || (!spent && !allowZero(month))) {
      $("remaining").textContent = "—";
      $("daily").textContent = "—";
      status($("budget-status"), "", "i", "支出の集計を確認中です", "同期が完了するまで予算残額は確定しません。");
      return;
    }
    if (!budgetReady()) {
      $("remaining").textContent = "—";
      $("daily").textContent = "—";
      const current=new Date();
      const otherMonth=view.budgetMonth.getFullYear()!==current.getFullYear() || view.budgetMonth.getMonth()!==current.getMonth();
      status($("budget-status"), "", "i", otherMonth ? "表示月の収入見込みを比較できません" : "予算を計算できます",
        otherMonth ? "現在の収入見込みを別の月の収入として扱わないため、残額は表示しません。" : "収入見込み・固定費・目標貯金額を入力してください。");
      return;
    }
    const income = incomeForecast(state,view.budgetMonth);
    status($("budget-status"), "", "…", "計算中です", "支出を反映しています。");
    try {
      const result = await postJson("/api/budget", {
        income,
        fixed:Number($("fixed").value),
        saving:Number($("saving").value),
        spent,
        month:app.monthPrefix(view.budgetMonth).slice(0, 7),
        today:app.dateKey(new Date()),
      });
      if (request !== view.budgetRequest) return;
      $("remaining").textContent = app.money.format(result.remaining);
      $("daily").textContent = result.daily === null ? "—" : app.money.format(result.daily);
      const labels = {
        safe:["✓", "順調です"],
        caution:["!", "支出ペースに注意"],
        danger:["!", "予算を超えています"],
      };
      const [icon, title] = labels[result.status] || ["i", "計算結果"];
      status($("budget-status"), result.status, icon, title, result.message || "予算を確認してください。");
    } catch (error) {
      if (request !== view.budgetRequest) return;
      status($("budget-status"), "error", "!", "予算を取得できません", "通信状況を確認して、もう一度お試しください。");
      console.error("Budget calculation failed:", error);
    }
  }
  function schedule() {
    clearTimeout(view.budgetTimer);
    view.budgetRequest++;
    renderCharts();
    view.budgetTimer = setTimeout(calculate, 250);
  }
  function refresh() {
    renderCalendar(); renderDay(); schedule();
  }
  function open() {
    refresh();
    finance?.open();
  }
  function startSession(ownerId) {
    finance?.close();
    finance = initFinancePanel(app,ownerId,{
      onOwnerChanged:app.onExpenseOwnerChanged,
      onChange:()=>{
        if (!$('app-root').hidden && !$('page-money').hidden && !$('page-budget').hidden) refresh();
      },
      onRestore:()=>{ renderSettings(); app.refreshRestoredShifts(); },
    });
  }
  function renderSettings() {
    $("fixed").value = state.budget.fixed;
    $("saving").value = state.budget.saving;
    $("income").disabled = state.incomeMode !== "manual";
    $("income").value = state.incomeMode === "manual" ? state.manualIncome : "";
    $("manual-income").setAttribute("aria-pressed", String(state.incomeMode === "manual"));
    $("auto-income").setAttribute("aria-pressed", String(state.incomeMode !== "manual"));
  }
  function init() {
    initChartDisclosures();
    expenseDialog = initFormDialog({
      dialog:$('expense-dialog'),
      form:$('expense-form'),
      closeButton:$('close-expense-dialog'),
      fallbackOpener:()=>$('open-expense-dialog'),
      onClose:resetExpenseForm,
    });
    $('open-expense-dialog').addEventListener('click', (event) => {
      resetExpenseForm();
      expenseDialog.open({ trigger:event.currentTarget, focus:$('expense-amount') });
    });
    window.addEventListener('daysync:logout', () => {
      finance?.close();
      finance = null;
      expenseDialog?.close({force:true});
      selectedCategory=null;
      clearTimeout(view.budgetTimer);
      view.budgetRequest++;
      $('expense-donut')?.replaceChildren();
      $('expense-category-chart-list')?.replaceChildren();
      $('expense-trend-bars')?.replaceChildren();
      if ($('expense-donut-total')) $('expense-donut-total').textContent='未取得';
      if ($('expense-income-forecast')) $('expense-income-forecast').textContent='未設定';
      if ($('expense-income-spent')) $('expense-income-spent').textContent='未取得';
      $('expense-list')?.replaceChildren();
      $('expense-calendar')?.replaceChildren();
      for (const id of ['expense-month-total','expense-day-total','remaining','daily']) $(id).textContent = '—';
      $('expense-write-error').textContent = '';
    });
    $("expense-previous").addEventListener("click", () => {
      view.budgetMonth = changeMonth(view.budgetMonth, -1);
      view.expenseDate = app.dateKey(view.budgetMonth);
      resetExpenseForm(); renderCalendar(); renderDay(); schedule();
    });
    $("expense-next").addEventListener("click", () => {
      view.budgetMonth = changeMonth(view.budgetMonth, 1);
      view.expenseDate = app.dateKey(view.budgetMonth);
      resetExpenseForm(); renderCalendar(); renderDay(); schedule();
    });
    $("expense-form").addEventListener("submit", submitExpense);
    $("cancel-expense-edit").addEventListener("click", () => expenseDialog.close());
    $("budget-form").addEventListener("submit", (event) => event.preventDefault());
    renderSettings();
    $("auto-income").addEventListener("click", () => {
      state.incomeMode = "auto";
      $("income").disabled = true;
      const estimate=shiftIncomeForMonth(state.shifts,state.hourly,view.budgetMonth);
      $("income").value = estimate===null ? "" : String(Math.round(estimate));
      $("auto-income").setAttribute("aria-pressed", "true");
      $("manual-income").setAttribute("aria-pressed", "false");
      app.saveState(); schedule();
    });
    $("manual-income").addEventListener("click", () => {
      state.incomeMode = "manual";
      $("income").disabled = false;
      $("income").value = state.manualIncome;
      $("auto-income").setAttribute("aria-pressed", "false");
      $("manual-income").setAttribute("aria-pressed", "true");
      app.saveState(); schedule();
    });
    $("budget-form").addEventListener("input", (event) => {
      const { id, value } = event.target;
      if (id === "income" && state.incomeMode === "manual") state.manualIncome = value;
      if (id === "fixed" || id === "saving") state.budget[id] = value;
      app.saveState(); schedule();
    });
    renderCalendar(); renderDay();
  }
  return { init, open, startSession, refresh, renderCalendar, renderDay, schedule, calculate };
}
