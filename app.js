const $ = id => document.getElementById(id);
const ambient = 25;
const temperatureTolerance = 2;
const overheatLimit = 1000;
const flowTimeConstant = 2.5;
const channels = ["퍼니스", "N₂", "H₂", "CO", "CO₂"];
const stageNames = ["Aging", "Heating", "Calcination", "Cooling", "Purging"];
const fields = ["temperature", "time", "mfc1", "mfc2", "mfc3", "mfc4"];
let recipe = [
  { stage: "Heating", temperature: 150, time: "01:00", mfc1: 50, mfc2: 0, mfc3: 0, mfc4: 0 },
  { stage: "Heating", temperature: 350, time: "02:00", mfc1: 50, mfc2: 20, mfc3: 0, mfc4: 0 },
  { stage: "Cooling", temperature: 25, time: "01:00", mfc1: 30, mfc2: 0, mfc3: 0, mfc4: 0 }
];
const idle = [ambient, 0, 0, 0, 0];
const maximums = [1200, 1000, 1000, 1000, 1000];
const manual = idle.map((value, i) => ({ enabled: false, value: i === 0 ? 150 : value }));
const remoteChannels = [5, 6, 7, 8].map(number => ({
  name: `MFC ${number}`, id: `remote-sv-${number}`, enabled: false, value: 0, measured: 0
}));
let measured = [...idle];
let target = idle;
let mode = "ready";
let testFault = null;
let program = [];
let index = 0;
let elapsed = 0;
let inStep = 0;
let waitingForTemperature = false;
let duration = 0;
let wallTime = 0;
const histories = Object.fromEntries(["auto", "manual"].map(kind => [kind, {
  kind, runs: [], active: null, selected: null, archived: [], session: new Map()
}]));
let editingHistory = false;
let runListDirty = true;
const checkedRuns = new Set();
let checkableRuns = new Set();
let manualTime = 0;
let historyDb;
const events = [];
let lastTick = performance.now();
const metricViews = channels.map((name, i) => {
  const card = document.createElement("article");
  card.className = "metric";
  card.innerHTML = `<h2>${name}</h2><strong></strong><small>${i === 0 ? "°C" : "sccm"} PV</small><p></p>`;
  $("metrics").append(card);
  return { pv: card.querySelector("strong"), sv: card.querySelector("p") };
});
const processInlets = channels.slice(1).map(name => {
  const inlet = document.createElement("li");
  inlet.className = "process-inlet";
  const label = document.createElement("b");
  label.textContent = name;
  const flow = document.createElement("span");
  inlet.append(label, flow);
  $("process-inlets").append(inlet);
  return { inlet, flow };
});

function renderProcess() {
  let inflow = 0;
  processInlets.forEach(({ inlet, flow }, i) => {
    const reading = measured[i + 1];
    inflow += reading;
    inlet.dataset.active = String(reading >= 0.05);
    flow.textContent = `${reading.toFixed(1)} sccm`;
  });
  $("process-temp").textContent = testFault?.kind === "sensor-loss" ? "—" : measured[0].toFixed(1);
  $("process-map").dataset.flow = String(inflow >= 0.05);
  $("process-map").dataset.hot = String(measured[0] >= 50);
}

function createManualView({ name, id, unit, minimum, maximum, value }) {
  const form = document.createElement("form");
  form.innerHTML = `<fieldset class="manual-channel">
    <legend>${name}</legend>
    <button type="button" aria-label="${name} 수동 출력" aria-pressed="false">OFF</button>
    <label for="${id}">설정값 (${unit})</label>
    <div class="manual-input">
      <input id="${id}" type="number" required min="${minimum}" max="${maximum}" step="any">
      <button type="submit">적용</button>
    </div>
  </fieldset>`;
  const fieldset = form.querySelector("fieldset");
  const toggle = form.querySelector("button");
  const input = form.querySelector("input");
  input.value = value;
  return { form, fieldset, toggle, input };
}

const manualViews = channels.map((name, i) => {
  const unit = i === 0 ? "°C" : "sccm";
  const { form, fieldset, toggle, input } = createManualView({
    name, id: `manual-sv-${i}`, unit, minimum: idle[i], maximum: maximums[i], value: manual[i].value
  });
  toggle.onclick = () => {
    if (!editable()) return;
    const enabled = !manual[i].enabled;
    if (enabled && !input.reportValidity()) return;
    if (enabled && !histories.manual.active) {
      manualTime = 0;
      startRun(histories.manual);
      sampleManual();
    }
    showActiveManual();
    if (enabled) manual[i].value = input.valueAsNumber;
    manual[i].enabled = enabled;
    updateManualTargets();
    sampleManual();
    log(`${name} 수동 ${enabled ? `ON · ${manual[i].value} ${unit}` : "OFF"}`);
    render();
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!editable()) return;
    manual[i].value = input.valueAsNumber;
    updateManualTargets();
    if (histories.manual.active) {
      showActiveManual();
      sampleManual();
    }
    log(`${name} 수동 설정값 ${manual[i].value} ${unit}`);
    render();
  };
  $("manual-channels").append(form);
  return { fieldset, toggle };
});

const remoteViews = remoteChannels.map(channel => {
  const { form, fieldset, toggle, input } = createManualView({
    ...channel, unit: "sccm", minimum: 0, maximum: 1000
  });
  const readings = document.createElement("p");
  readings.className = "remote-readings";
  const sv = document.createElement("span");
  const pv = document.createElement("span");
  readings.append(sv, pv);
  fieldset.append(readings);
  toggle.onclick = () => {
    const enabled = !channel.enabled;
    if (enabled && !input.reportValidity()) return;
    if (enabled) channel.value = input.valueAsNumber;
    channel.enabled = enabled;
    log(`${channel.name} 원격 수동 ${enabled ? `ON · ${channel.value} sccm` : "OFF"}`);
    renderRemote();
  };
  form.onsubmit = event => {
    event.preventDefault();
    channel.value = input.valueAsNumber;
    log(`${channel.name} 원격 수동 설정값 ${channel.value} sccm`);
    renderRemote();
  };
  $("remote-channels").append(form);
  return { toggle, sv, pv };
});

function renderRemote() {
  let enabledCount = 0;
  remoteChannels.forEach((channel, i) => {
    const { toggle, sv, pv } = remoteViews[i];
    if (channel.enabled) enabledCount++;
    toggle.textContent = channel.enabled ? "ON" : "OFF";
    toggle.setAttribute("aria-pressed", String(channel.enabled));
    sv.textContent = `SV ${(channel.enabled ? channel.value : 0).toFixed(1)} sccm`;
    pv.textContent = `PV ${channel.measured.toFixed(1)} sccm`;
  });
  $("remote-status").textContent = enabledCount ? `MFC 5–8 · ${enabledCount}개 채널 ON` : "MFC 5–8 · 출력 꺼짐";
}

function updateManualTargets() {
  target = manual.map(({ enabled, value }, i) => enabled ? value : idle[i]);
}

function editable() {
  return ["ready", "complete", "stopped"].includes(mode);
}

function renderRecipe() {
  $("recipe").replaceChildren();
  recipe.forEach((row, i) => {
    const tr = $("recipe").insertRow();
    tr.insertCell().textContent = i + 1;
    const stage = document.createElement("select");
    stage.className = "stage-select";
    stage.setAttribute("aria-label", `${i + 1}단계 이름`);
    stage.add(new Option("미지정", ""));
    for (const name of stageNames) stage.add(new Option(name, name));
    if (row.stage && !stageNames.includes(row.stage)) stage.add(new Option(row.stage, row.stage));
    stage.disabled = !editable();
    stage.value = row.stage ?? "";
    stage.onchange = () => { row.stage = stage.value; };
    tr.insertCell().append(stage);
    fields.forEach((field, j) => {
      const input = document.createElement("input");
      input.setAttribute("aria-label", `${i + 1}단계 ${["온도", "시간", ...channels.slice(1)][j]}`);
      input.inputMode = field === "time" ? "text" : "decimal";
      input.value = row[field];
      input.disabled = !editable();
      input.addEventListener("input", () => { row[field] = input.value; });
      tr.insertCell().append(input);
      if (field === "time") {
        const timing = document.createElement("select");
        timing.setAttribute("aria-label", `${i + 1}단계 시간 시작 조건`);
        timing.setAttribute("aria-describedby", "timing-note");
        timing.add(new Option("단계 시작과 동시에", "immediate"));
        timing.add(new Option("목표 온도 도달 후", "after-target"));
        timing.value = row.holdAfterTarget ? "after-target" : "immediate";
        timing.disabled = !editable();
        timing.onchange = () => { row.holdAfterTarget = timing.value === "after-target"; };
        tr.insertCell().append(timing);
      }
    });
    const remove = document.createElement("button");
    remove.textContent = "삭제";
    remove.setAttribute("aria-label", `${i + 1}단계 삭제`);
    remove.disabled = !editable() || recipe.length === 1;
    remove.onclick = () => { recipe.splice(i, 1); renderRecipe(); };
    tr.insertCell().append(remove);
  });
  $("load").disabled = $("add").disabled = !editable();
  renderPreview();
}

function validate(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) {
    throw new Error("운전 조건에는 1~100개 단계가 필요합니다.");
  }
  return rows.map((row, i) => {
    const time = typeof row?.time === "string" && /^([0-9]{1,3}):([0-5][0-9])$/.exec(row.time.trim());
    const seconds = time && (+time[1] * 60 + +time[2]);
    if (!seconds) throw new Error(`${i + 1}단계 시간을 분:초로 입력하세요. 예) 01:30`);
    if (row.holdAfterTarget !== undefined && typeof row.holdAfterTarget !== "boolean") {
      throw new Error(`${i + 1}단계 시간 시작 조건을 확인하세요.`);
    }
    const stage = row.stage ?? "";
    if (typeof stage !== "string" || stage.trim().length > 40) {
      throw new Error(`${i + 1}단계 이름을 40자 이내로 입력하세요.`);
    }
    const normalized = { stage: stage.trim(), time: clock(seconds), holdAfterTarget: row.holdAfterTarget ?? false };
    for (const [i, field] of fields.filter(field => field !== "time").entries()) {
      const raw = row[field];
      const number = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
      const minimum = idle[i];
      const maximum = maximums[i];
      if (!Number.isFinite(number) || number < minimum || number > maximum) {
        const label = field === "temperature" ? "온도" : channels[i];
        throw new Error(`${i + 1}단계 ${label}의 모의 입력 범위는 ${minimum}~${maximum}입니다.`);
      }
      normalized[field] = number;
    }
    return { ...normalized, seconds };
  });
}

function clock(seconds) {
  const rounded = Math.max(0, Math.ceil(seconds));
  return `${String(Math.floor(rounded / 60)).padStart(2, "0")}:${String(rounded % 60).padStart(2, "0")}`;
}

function showLog({ time, message }) {
  const entry = document.createElement("li");
  const stamp = document.createElement("time");
  stamp.dateTime = time;
  stamp.textContent = new Date(time).toLocaleString("ko-KR");
  entry.append(stamp, message);
  $("log").prepend(entry);
  if ($("log").children.length > 200) $("log").lastElementChild.remove();
}

function storageError() {
  $("history-status").textContent = "브라우저에 운전 기록을 저장할 수 없습니다. 현재 기록은 CSV로 내려받을 수 있습니다.";
}

function historyWrite(write) {
  if (!historyDb) return;
  try {
    const transaction = historyDb.transaction("history", "readwrite");
    transaction.onabort = storageError;
    write(transaction.objectStore("history"));
  } catch {
    storageError();
  }
}

function historyRange(kind) {
  return IDBKeyRange.bound([kind, 0], [kind, Number.MAX_SAFE_INTEGER]);
}

function persist(kind, index, value) {
  historyWrite(store => store.put(value, [kind, index]));
}

function runKind(history, id) {
  return id === 0 ? history.kind : `${history.kind}:${id}`;
}

function listKind(history) {
  return history.kind === "auto" ? "runs" : "manual-runs";
}

function currentHistory() {
  return histories[$("chart-source").value];
}

function historyLabel(history) {
  return history.kind === "auto" ? "자동 운전" : "수동 운전";
}

function selectedReadings(history) {
  return history.session.get(history.selected) ?? history.archived;
}

function startRun(history) {
  const id = Math.max(Date.now(), (history.runs.at(-1)?.id ?? 0) + 1);
  const run = { id };
  history.runs.push(run);
  history.active = run;
  history.selected = id;
  history.archived = [];
  history.session.set(id, []);
  persist(listKind(history), id, run);
  showHistory(history);
}

function addReading(history, reading) {
  const id = history.active.id;
  const samples = history.session.get(id);
  persist(runKind(history, id), samples.length, reading);
  samples.push(reading);
}

function runLabel(history, run) {
  return run.name || (run.id === 0 ? `기존 ${historyLabel(history)} 기록` : new Date(run.id).toLocaleString("ko-KR"));
}

function renderRuns() {
  runListDirty = true;
  const history = currentHistory();
  const select = $("history-run");
  select.replaceChildren();
  if (!history.runs.length) select.add(new Option(`${historyLabel(history)} 기록 없음`, ""));
  for (const run of [...history.runs].reverse()) {
    const label = run.name && run.id !== 0 ? `${run.name} · ${new Date(run.id).toLocaleString("ko-KR")}` : runLabel(history, run);
    select.add(new Option(label, String(run.id)));
  }
  select.value = history.selected === null ? "" : String(history.selected);
}

function filteredRuns() {
  const query = $("run-search").value.trim().normalize().toLocaleLowerCase();
  const kind = $("run-kind-filter").value;
  const from = $("run-date-from").value;
  const to = $("run-date-to").value;
  const firstDay = from ? new Date(`${from}T00:00:00`).getTime() : -Infinity;
  const nextDay = to ? new Date(`${to}T00:00:00`) : null;
  const lastDayEnd = nextDay ? nextDay.setDate(nextDay.getDate() + 1) : Infinity;
  const invalidDates = firstDay >= lastDayEnd;
  const entries = invalidDates ? [] : Object.values(histories)
    .filter(history => kind === "all" || history.kind === kind)
    .flatMap(history => history.runs
      .filter(run => !(from || to) || (run.id !== 0 && run.id >= firstDay && run.id < lastDayEnd))
      .filter(run => runLabel(history, run).normalize().toLocaleLowerCase().includes(query))
      .map(run => ({ history, run })));
  entries.sort((a, b) => b.run.id - a.run.id);
  return { entries, invalidDates };
}

function runListValues(history, run) {
  const date = run.id === 0 ? "" : new Date(run.id).toLocaleString("ko-KR");
  const active = run === history.active;
  const status = active && history.kind === "auto" && mode === "paused" ? "일시정지"
    : active && (history.kind === "manual" || mode === "running") ? "기록 중" : "저장됨";
  return [runLabel(history, run), historyLabel(history), date, status];
}

function runKey(history, run) {
  return `${history.kind}-${run.id}`;
}

function renderCheckedDelete() {
  const button = $("checked-runs-delete");
  button.disabled = editingHistory || !checkedRuns.size;
  $("checked-runs-csv").disabled = !checkedRuns.size;
  button.textContent = checkedRuns.size ? `체크한 기록 삭제 (${checkedRuns.size}건)` : "체크한 기록 삭제";
  const selectAll = $("check-all-runs");
  selectAll.disabled = editingHistory || !checkableRuns.size;
  selectAll.checked = checkableRuns.size > 0 && checkedRuns.size === checkableRuns.size;
  selectAll.indeterminate = checkedRuns.size > 0 && checkedRuns.size < checkableRuns.size;
}

function renderRunList() {
  const table = $("run-list");
  const focused = table.contains(document.activeElement) ? document.activeElement.dataset.runKey : null;
  table.replaceChildren();
  const { entries, invalidDates } = filteredRuns();
  checkableRuns = new Set(entries.filter(({ history, run }) => canDeleteRun(history, run.id))
    .map(({ history, run }) => runKey(history, run)));
  for (const key of checkedRuns) {
    if (!checkableRuns.has(key)) checkedRuns.delete(key);
  }
  renderCheckedDelete();
  $("run-filter-status").textContent = invalidDates ? "종료일을 시작일과 같거나 이후로 선택하세요." : "";
  $("run-list-csv").disabled = !entries.length;
  $("run-list-delete").disabled = editingHistory || !entries.some(({ history, run }) => canDeleteRun(history, run.id));
  if (!entries.length) {
    const cell = table.insertRow().insertCell();
    cell.colSpan = 6;
    cell.className = "empty";
    const hasRuns = Object.values(histories).some(history => history.runs.length);
    cell.textContent = hasRuns ? "검색 조건에 맞는 운전 기록이 없습니다." : "저장된 운전 기록이 없습니다.";
    return;
  }
  for (const { history, run } of entries) {
    const row = table.insertRow();
    const key = runKey(history, run);
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = checkedRuns.has(key);
    checkbox.disabled = editingHistory || !checkableRuns.has(key);
    checkbox.dataset.runKey = `check-${key}`;
    checkbox.setAttribute("aria-label", `${historyLabel(history)} ${runLabel(history, run)} 삭제 대상으로 체크`);
    checkbox.onchange = () => {
      if (checkbox.checked) checkedRuns.add(key);
      else checkedRuns.delete(key);
      renderCheckedDelete();
    };
    row.insertCell().append(checkbox);
    const selected = history === currentHistory() && run.id === history.selected;
    row.classList.toggle("selected", selected);
    for (const value of runListValues(history, run)) row.insertCell().textContent = value || "—";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = selected ? "선택됨" : "선택";
    button.setAttribute("aria-label", `${historyLabel(history)} ${runLabel(history, run)}`);
    button.setAttribute("aria-pressed", String(selected));
    button.dataset.runKey = key;
    button.disabled = editingHistory;
    button.onclick = () => {
      $("chart-source").value = history.kind;
      selectRun(history, run.id);
    };
    row.insertCell().append(button);
    if (checkbox.dataset.runKey === focused) checkbox.focus();
    if (button.dataset.runKey === focused) button.focus();
  }
}

function fillRunName() {
  const history = currentHistory();
  const run = history.runs.find(run => run.id === history.selected);
  $("run-name-label").textContent = `${historyLabel(history)} 기록 이름`;
  $("run-name").value = run ? runLabel(history, run) : "";
  $("run-message").textContent = "";
}

function showHistory(history) {
  $("chart-source").value = history.kind;
  renderRuns();
  fillRunName();
}

function showActiveManual() {
  const history = histories.manual;
  if (history.selected !== history.active.id) selectRun(history, history.active.id);
  if (currentHistory() !== history) showHistory(history);
}

async function selectRun(history, id) {
  history.selected = id;
  history.archived = [];
  if (history === currentHistory()) showHistory(history);
  render();
  if (id === null || history.session.has(id) || !historyDb) return;
  try {
    const samples = await new Promise((resolve, reject) => {
      const store = historyDb.transaction("history").objectStore("history");
      const request = store.getAll(historyRange(runKind(history, id)));
      request.onsuccess = () => resolve(request.result);
      request.onerror = reject;
    });
    if (id === history.selected) {
      history.archived = samples;
      render();
    }
  } catch {
    storageError();
  }
}

async function editHistory(write) {
  if (!historyDb) return;
  await new Promise((resolve, reject) => {
    const transaction = historyDb.transaction("history", "readwrite");
    transaction.oncomplete = resolve;
    transaction.onabort = reject;
    write(transaction.objectStore("history"));
  });
}

function canDeleteRun(history, id) {
  const active = history.kind === "manual" || ["running", "paused"].includes(mode);
  return id !== null && (id !== history.active?.id || !active);
}

async function manageRun(action) {
  const history = currentHistory();
  const run = history.runs.find(run => run.id === history.selected);
  if (!run) return;
  await changeHistory("run-message", () => action(history, run));
}

async function changeHistory(messageId, action) {
  if (editingHistory) return;
  editingHistory = true;
  runListDirty = true;
  render();
  try {
    await action();
  } catch {
    $(messageId).textContent = "운전 기록을 변경할 수 없습니다.";
  } finally {
    editingHistory = false;
    runListDirty = true;
    render();
  }
}

async function deleteRuns(entries) {
  await editHistory(store => {
    for (const { history, run } of entries) {
      store.delete([listKind(history), run.id]);
      store.delete(historyRange(runKind(history, run.id)));
    }
  });
  for (const { history, run } of entries) {
    history.runs.splice(history.runs.indexOf(run), 1);
    history.session.delete(run.id);
    if (run === history.active) history.active = null;
  }
  for (const history of Object.values(histories)) {
    if (entries.some(entry => entry.history === history && entry.run.id === history.selected)) {
      await selectRun(history, history.runs.at(-1)?.id ?? null);
    }
  }
  renderRuns();
}

function restoreHistory() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("kier-furnace-simulator", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("history");
    open.onerror = open.onblocked = reject;
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("history", "readonly");
      const store = transaction.objectStore("history");
      const eventLog = store.getAll(historyRange("events"));
      for (const history of Object.values(histories)) {
        const legacy = store.count(historyRange(history.kind));
        const runList = store.getAll(historyRange(listKind(history)));
        runList.onsuccess = () => {
          history.runs = runList.result;
          if (legacy.result && !history.runs.some(run => run.id === 0)) history.runs.unshift({ id: 0 });
          history.selected = history.runs.at(-1)?.id ?? null;
          if (history.selected !== null) {
            const latest = store.getAll(historyRange(runKind(history, history.selected)));
            latest.onsuccess = () => { history.archived = latest.result; };
          }
        };
      }
      transaction.onabort = () => { db.close(); reject(); };
      transaction.oncomplete = () => {
        historyDb = db;
        for (const event of eventLog.result) events.push(event);
        if (histories.auto.selected === null && histories.manual.selected !== null) $("chart-source").value = "manual";
        events.slice(-200).forEach(showLog);
        resolve();
      };
    };
  });
}

function log(message) {
  const event = { time: new Date().toISOString(), message };
  persist("events", events.length, event);
  events.push(event);
  showLog(event);
}

function transition(next, message) {
  mode = next;
  runListDirty = true;
  log(message);
  renderRecipe();
  render();
}

function setStep() {
  const row = program[index];
  target = [row.temperature, row.mfc1, row.mfc2, row.mfc3, row.mfc4];
  waitingForTemperature = row.holdAfterTarget;
  log(`${index + 1}단계${row.stage ? ` (${row.stage})` : ""} 시작${waitingForTemperature ? " · 목표 온도 도달 대기" : ""}`);
}

function sample() {
  const reading = { time: wallTime, step: index + 1, mode, target: [...target], measured: visibleMeasurements() };
  addReading(histories.auto, reading);
}

function sampleManual() {
  const reading = { time: manualTime, target: [...target], measured: visibleMeasurements() };
  addReading(histories.manual, reading);
}

function visibleMeasurements() {
  const readings = [...measured];
  if (testFault?.kind === "sensor-loss") readings[0] = null;
  return readings;
}

function temperatureTimeConstant(current, goal) {
  return goal >= current ? 38 : 85;
}

function timeToTemperature(current, goal) {
  const difference = Math.abs(goal - current);
  return difference <= temperatureTolerance ? 0
    : temperatureTimeConstant(current, goal) * Math.log(difference / temperatureTolerance);
}

function drift(current, goal, seconds, tau) {
  return goal + (current - goal) * Math.exp(-seconds / tau);
}

function approach(seconds) {
  const temperatureTau = temperatureTimeConstant(measured[0], target[0]);
  measured = measured.map((value, i) => {
    const tau = i === 0 ? temperatureTau : flowTimeConstant;
    return drift(value, target[i], seconds, tau);
  });
}

function advance(seconds) {
  if (mode === "paused") {
    approach(seconds);
    wallTime += seconds;
    sample();
    return;
  }
  while (mode === "running" && seconds > 0) {
    if (waitingForTemperature) {
      const timeToTarget = timeToTemperature(measured[0], target[0]);
      const wait = Math.min(seconds, timeToTarget);
      approach(wait);
      wallTime += wait;
      seconds -= wait;
      if (wait < timeToTarget) {
        sample();
        break;
      }
      waitingForTemperature = false;
      log(`${index + 1}단계 목표 온도 도달 · 유지 시간 시작`);
      sample();
      if (seconds === 0) break;
    }
    const remaining = program[index].seconds - inStep;
    const delta = Math.min(seconds, remaining);
    approach(delta);
    inStep += delta;
    elapsed += delta;
    wallTime += delta;
    seconds -= delta;
    sample();
    if (delta < remaining) break;
    if (index === program.length - 1) {
      target = idle;
      transition("complete", "운전 완료");
      sample();
    } else {
      index++;
      inStep = 0;
      setStep();
      sample();
    }
  }
  if (mode !== "running") approach(seconds);
}

const series = {
  temperature: [{ i: 0, name: "온도 SV", color: "#8aa7ff", sv: true }, { i: 0, name: "온도 PV", color: "#f3af65" }],
  flow: channels.slice(1).flatMap((name, i) => {
    const color = ["#67e2c1", "#8aa7ff", "#f3af65", "#df9bf2"][i];
    return [{ i: i + 1, name: name + " PV", color }, { i: i + 1, name: name + " SV", color, sv: true }];
  })
};

function previewSchedule(steps, startingTemperature) {
  let temperature = startingTemperature;
  let start = 0;
  return steps.map(step => {
    const wait = step.holdAfterTarget ? timeToTemperature(temperature, step.temperature) : 0;
    const length = wait + step.seconds;
    const end = start + length;
    const points = [step.temperature, step.mfc1, step.mfc2, step.mfc3, step.mfc4];
    const preview = { start, wait, end, points, time: step.time, stage: step.stage };
    temperature = drift(temperature, step.temperature, length, temperatureTimeConstant(temperature, step.temperature));
    start = end;
    return preview;
  });
}

const previewColors = [series.temperature[1].color, ...series.flow.filter(line => !line.sv).map(line => line.color)];

function drawPreview(schedule) {
  const canvas = $("preview-chart");
  const width = canvas.clientWidth;
  if (width < 100) return;
  const height = canvas.clientHeight;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext("2d");
  context.setTransform(scale, 0, 0, scale, 0, 0);
  const duration = schedule.at(-1).end;
  const left = 49;
  const right = width - 16;
  const x = seconds => left + seconds / duration * (right - left);
  const plots = [
    { label: "온도 (°C)", top: 26, bottom: height / 2 - 12, indices: [0] },
    { label: "유량 (sccm)", top: height / 2 + 20, bottom: height - 31, indices: [1, 2, 3, 4] }
  ];
  context.font = "11px Segoe UI, Malgun Gothic, sans-serif";
  for (const plot of plots) {
    const peak = Math.max(...schedule.flatMap(step => plot.indices.map(i => step.points[i])));
    const max = Math.max(50, Math.ceil(peak / 50) * 50);
    const y = value => plot.bottom - value / max * (plot.bottom - plot.top);
    for (const { start, wait } of schedule) {
      if (!wait) continue;
      context.fillStyle = "#c499552e";
      context.fillRect(x(start), plot.top, x(start + wait) - x(start), plot.bottom - plot.top);
    }
    context.fillStyle = "#c3cedd";
    context.textAlign = "left";
    context.fillText(plot.label, left, plot.top - 9);
    context.textAlign = "right";
    context.strokeStyle = "#34465c";
    context.lineWidth = 1;
    for (const value of [0, max / 2, max]) {
      const level = y(value);
      context.beginPath();
      context.moveTo(left, level);
      context.lineTo(right, level);
      context.stroke();
      context.fillText(String(value), left - 6, level + 4);
    }
    for (const [i, step] of schedule.entries()) {
      const start = x(step.start);
      const end = x(step.end);
      context.strokeStyle = "#53677e";
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(start, plot.top);
      context.lineTo(start, plot.bottom);
      context.stroke();
      if (plot.indices[0] === 0 && end - start >= 35) {
        context.textAlign = "left";
        context.fillText(`${i + 1}단계${step.stage ? ` · ${step.stage}` : ""}`, start + 5, plot.top + 13, end - start - 8);
      }
    }
    for (const [i, channel] of plot.indices.entries()) {
      context.strokeStyle = previewColors[channel];
      context.lineWidth = 2;
      if (i) context.setLineDash([6, i * 3]);
      context.beginPath();
      for (const [j, step] of schedule.entries()) {
        const level = y(step.points[channel]);
        if (j) context.lineTo(x(step.start), level);
        else context.moveTo(x(step.start), level);
        context.lineTo(x(step.end), level);
      }
      context.stroke();
      context.setLineDash([]);
    }
  }
  const ticks = width < 420 ? 2 : 4;
  for (let i = 0; i <= ticks; i++) {
    const time = duration * i / ticks;
    context.textAlign = i === 0 ? "left" : i === ticks ? "right" : "center";
    context.fillText(clock(time), x(time), height - 11);
  }
}

function renderPreview() {
  if (!$("recipe-preview").open || $("simulation-panel").hidden) return;
  let schedule;
  const startingTemperature = measured[0];
  try {
    schedule = previewSchedule(validate(recipe), startingTemperature);
  } catch (error) {
    $("preview-content").hidden = true;
    $("preview-error").textContent = error.message;
    return;
  }
  $("preview-error").textContent = "";
  $("preview-content").hidden = false;
  const legend = channels.map((name, i) => {
    const label = document.createElement("span");
    const key = document.createElement("i");
    key.style.borderColor = previewColors[i];
    key.style.borderTopStyle = i > 1 ? "dashed" : "solid";
    label.append(key, name);
    return label;
  });
  $("preview-legend").replaceChildren(...legend);
  $("preview-summary").textContent = `시작 온도 ${startingTemperature.toFixed(1)} °C · 예상 총 시간 ${clock(schedule.at(-1).end)} (분:초) · 음영은 예상 온도 도달 대기`;
  const table = $("preview-steps");
  table.replaceChildren();
  schedule.forEach(({ start, wait, end, points, time, stage }, i) => {
    const row = table.insertRow();
    const values = [i + 1, stage || "—", clock(start), points[0], clock(wait), time, clock(end)];
    for (const value of values) row.insertCell().textContent = value;
  });
  drawPreview(schedule);
}

function renderLegend() {
  $("legend").replaceChildren(...series[$("series").value].map(line => {
    const label = document.createElement("span");
    const key = document.createElement("i");
    key.style.borderColor = line.color;
    key.style.borderTopStyle = line.sv ? "dashed" : "solid";
    label.append(key, line.name);
    return label;
  }));
}

const trendRanges = { temperature: {}, flow: {} };
const trendUnits = { temperature: "°C", flow: "sccm" };
const trendTick = new Intl.NumberFormat("ko-KR", { maximumSignificantDigits: 8, useGrouping: false });

function syncTrendRangeControls() {
  const type = $("series").value;
  const range = trendRanges[type];
  for (const axis of ["x", "y"]) {
    ["min", "max"].forEach((bound, index) => {
      $(`chart-${axis}-${bound}`).value = range[axis]?.[index] ?? "";
    });
  }
  const unit = trendUnits[type];
  $("chart-y-min-label").textContent = `Y 최솟값 (${unit})`;
  $("chart-y-max-label").textContent = `Y 최댓값 (${unit})`;
  $("chart").setAttribute("aria-label", `경과 시간(분)에 따른 ${type === "temperature" ? "퍼니스 온도" : "가스 유량"} 설정값과 측정값(${unit}) 그래프`);
  $("chart-range-message").textContent = "";
}

function readTrendRange(axis) {
  const low = $(`chart-${axis}-min`);
  const high = $(`chart-${axis}-max`);
  if (!low.value && !high.value) return undefined;
  const bounds = [low.valueAsNumber, high.valueAsNumber];
  const factor = axis === "x" ? 60 : 1;
  if (!bounds.every(value => Number.isFinite(value * factor)) ||
      !(bounds[0] < bounds[1]) || !Number.isFinite((bounds[1] - bounds[0]) * factor)) {
    throw new Error(`${axis.toUpperCase()}축 범위의 두 값을 입력하고 시작값을 종료값보다 작게 설정하세요.`);
  }
  return bounds;
}

$("chart-range-form").onsubmit = event => {
  event.preventDefault();
  try {
    trendRanges[$("series").value] = { x: readTrendRange("x"), y: readTrendRange("y") };
    $("chart-range-message").textContent = "축 범위를 적용했습니다.";
    chart();
  } catch (error) {
    $("chart-range-message").textContent = error.message;
  }
};

$("chart-range-reset").onclick = () => {
  trendRanges[$("series").value] = {};
  syncTrendRangeControls();
  chart();
};

function chart() {
  const canvas = $("chart");
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 90 || height < 60) return;
  const scale = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
  }
  const context = canvas.getContext("2d");
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);
  const type = $("series").value;
  const lines = series[type];
  const range = trendRanges[type];
  const plot = { left: 66, right: width - 15, top: 12, bottom: height - 48 };
  const history = currentHistory();
  const isManual = history.kind === "manual";
  const source = selectedReadings(history);
  const time = source.at(-1)?.time ?? 0;
  const liveAuto = history.kind === "auto" && history.selected === history.active?.id && ["running", "paused"].includes(mode);
  const automaticStart = Math.max(0, time - 3600);
  const [cutoff, end] = range.x?.map(minutes => minutes * 60) ??
    [automaticStart, Math.max(time, liveAuto ? duration : 0, 60)];
  let endIndex = source.length;
  while (endIndex > 0 && source[endIndex - 1].time > end) endIndex--;
  let firstIndex = endIndex;
  while (firstIndex > 0 && source[firstIndex - 1].time >= cutoff) firstIndex--;
  const visible = source.slice(firstIndex, endIndex);
  let maximum = 50;
  let minimum = 0;
  for (const sample of visible) {
    for (const line of lines) {
      const value = (line.sv ? sample.target : sample.measured)[line.i];
      if (!Number.isFinite(value)) continue;
      maximum = Math.max(maximum, value);

    }
  }
  if (liveAuto && lines[0].i === 0) {
    for (const row of program) maximum = Math.max(maximum, row.temperature);
  }
  [minimum, maximum] = range.y ?? [Math.floor(minimum / 10) * 10, Math.ceil(maximum / 50) * 50];
  const x = t => plot.left + (t - cutoff) / (end - cutoff) * (plot.right - plot.left);
  const y = v => plot.bottom - (v - minimum) / (maximum - minimum) * (plot.bottom - plot.top);
  context.font = "11px Segoe UI";
  context.strokeStyle = "#303a4b";
  context.fillStyle = "#aab7cc";
  for (let i = 0; i <= 4; i++) {
    const value = minimum + i * (maximum - minimum) / 4;
    const level = y(value);
    context.beginPath();
    context.moveTo(plot.left, level);
    context.lineTo(plot.right, level);
    context.stroke();
    context.textAlign = "right";
    context.fillText(trendTick.format(value), plot.left - 7, level + 4, plot.left - 23);
  }
  const firstMinute = cutoff / 60;
  const lastMinute = end / 60;
  const minuteStep = Math.max(1, Math.ceil((lastMinute - firstMinute) / 4));
  const firstTick = Math.ceil(firstMinute / minuteStep) * minuteStep;
  for (let i = 0; i <= 4; i++) {
    const minute = firstTick + i * minuteStep;
    if (minute > lastMinute) break;
    const position = x(minute * 60);
    context.beginPath();
    context.moveTo(position, plot.top);
    context.lineTo(position, plot.bottom);
    context.stroke();
    context.textAlign = position > plot.right - 15 ? "right" : "center";
    context.fillText(String(minute), position, plot.bottom + 16);
  }
  context.textAlign = "center";
  context.fillText("경과 시간 (분)", (plot.left + plot.right) / 2, height - 7);
  context.save();
  context.translate(13, (plot.top + plot.bottom) / 2);
  context.rotate(-Math.PI / 2);
  context.fillText(type === "temperature" ? "온도 (°C)" : "유량 (sccm)", 0, 0);
  context.restore();
  if (!visible.length) {
    context.textAlign = "center";
    const hint = source.length ? "선택한 시간 범위에 측정값이 없습니다"
      : isManual ? "채널을 켜면 수동 운전 측정값이 표시됩니다" : "운전을 시작하면 측정값이 표시됩니다";
    context.fillText(hint, (plot.left + plot.right) / 2, height / 2);
  }
  const plotted = source.slice(Math.max(0, firstIndex - 1), Math.min(source.length, endIndex + 1));
  context.save();
  context.beginPath();
  context.rect(plot.left, plot.top, plot.right - plot.left, plot.bottom - plot.top);
  context.clip();
  for (const line of lines) {
    context.strokeStyle = line.color;
    context.lineWidth = 1.7;
    context.setLineDash(line.sv ? [5, 4] : []);
    context.beginPath();
    let connected = false;
    for (const sample of plotted) {
      const value = (line.sv ? sample.target : sample.measured)[line.i];
      if (!Number.isFinite(value)) {
        connected = false;
        continue;
      }
      if (connected) context.lineTo(x(sample.time), y(value));
      else context.moveTo(x(sample.time), y(value));
      connected = true;
    }
    context.stroke();
  }
  context.restore();
}

function render() {
  if (runListDirty) {
    renderRunList();
    runListDirty = false;
  }
  const readings = visibleMeasurements();
  metricViews.forEach((card, i) => {
    card.pv.textContent = readings[i]?.toFixed(1) ?? "—";
    card.sv.textContent = `SV ${target[i].toFixed(1)} ${i ? "sccm" : "°C"}`;
  });
  renderProcess();
  renderRemote();
  const active = mode === "running" || mode === "paused";
  $("state").dataset.mode = mode;
  $("state").textContent = { ready: "대기", armed: "준비 완료", running: "운전 중", paused: "일시정지", stopped: "정지", complete: "완료" }[mode];
  const stage = active ? program[index].stage : "";
  $("step").textContent = active ? `${index + 1} / ${program.length}${stage ? ` · ${stage}` : ""}` : "—";
  $("step-phase").textContent = !active ? "—" : waitingForTemperature ? "목표 온도 도달 대기" : program[index].holdAfterTarget ? "온도 유지" : "시간 계측 중";
  $("timing-runtime-note").hidden = !(active || mode === "armed") || !program.slice(index).some(row => row.holdAfterTarget);
  $("remaining").textContent = active ? clock(program[index].seconds - inStep) : "—";
  $("total").textContent = active || mode === "armed" ? clock(duration - elapsed) : "—";
  $("progress").value = duration ? elapsed / duration : 0;
  $("arm").disabled = active || editingHistory || !!testFault;
  $("arm").textContent = mode === "armed" ? "준비 해제" : "운전 준비";
  $("run").disabled = mode !== "armed" || editingHistory || !!testFault;
  $("pause").disabled = !active;
  $("pause").textContent = mode === "paused" ? "재개" : "일시정지";
  $("stop").disabled = !active;
  const manualAvailable = editable() && !testFault;
  $("manual-status").textContent = testFault ? "테스트 알람 해제 필요" : manualAvailable ? "채널별 수동 조작 가능" : "자동 운전 · 수동 제어 잠김";
  manualViews.forEach(({ fieldset, toggle }, i) => {
    fieldset.disabled = !manualAvailable || editingHistory;
    const enabled = manual[i].enabled;
    toggle.textContent = enabled ? "ON" : "OFF";
    toggle.setAttribute("aria-pressed", String(enabled));
  });
  $("csv").disabled = !selectedReadings(histories.auto).length;
  $("chart-source").disabled = editingHistory;
  $("history-run").disabled = !currentHistory().runs.length || editingHistory;
  $("run-management").hidden = currentHistory().selected === null;
  $("view-trend").disabled = currentHistory().selected === null;
  $("run-name").disabled = $("rename-run").disabled = editingHistory;
  const history = currentHistory();
  $("delete-run").disabled = editingHistory || !canDeleteRun(history, history.selected);
  $("manual-csv").disabled = !selectedReadings(histories.manual).length;
  $("end-manual").disabled = !histories.manual.active || editingHistory;
  const high = readings[0] > overheatLimit;
  const alarm = testFault?.message ?? (high ? "모의 알람 · 측정 온도 1000 °C 초과" : "모의 알람 없음");
  if ($("alarm").textContent !== alarm) {
    $("alarm").textContent = alarm;
    $("alarm").classList.toggle("active", high || !!testFault);
    if (high && !testFault) log(alarm);
  }
  $("inject-fault").disabled = !!testFault || !(active || histories.manual.active);
  $("clear-fault").disabled = !testFault;
  chart();
}

function attempt(action) {
  $("message").textContent = "";
  try {
    action();
  } catch (error) {
    $("message").textContent = error.message;
  }
}

function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$("add").onclick = () => attempt(() => {
  if (recipe.length >= 100) throw new Error("최대 100개 단계까지 추가할 수 있습니다.");
  recipe.push({ ...recipe.at(-1) });
  renderRecipe();
});
$("save").onclick = () => attempt(() => {
  const steps = validate(recipe).map(({ seconds, ...row }) => row);
  download("furnace-recipe.json", JSON.stringify({ version: 1, steps }, null, 2), "application/json");
});
$("load").onclick = () => $("file").click();
$("file").onchange = async () => {
  const file = $("file").files[0];
  $("file").value = "";
  if (!file) return;
  try {
    const document = JSON.parse(await file.text());
    if (!editable()) return;
    attempt(() => {
      if (document?.version !== 1) throw new Error("이 시뮬레이터에서 저장한 운전 조건 JSON을 선택하세요.");
      recipe = validate(document.steps).map(({ seconds, ...row }) => row);
      renderRecipe();
    });
  } catch {
    $("message").textContent = "운전 조건 JSON을 읽을 수 없습니다.";
  }
};
$("arm").onclick = () => attempt(() => {
  if (mode === "armed") {
    transition("ready", "운전 준비 해제");
    return;
  }
  program = validate(recipe);
  endManual("자동 운전 준비로 수동 기록 종료");
  duration = program.reduce((sum, row) => sum + row.seconds, 0);
  index = 0;
  elapsed = 0;
  transition("armed", "운전 조건 확인 완료");
});
$("run").onclick = () => {
  index = 0;
  inStep = elapsed = wallTime = 0;
  lastTick = performance.now();
  startRun(histories.auto);
  transition("running", "모의 운전 시작");
  setStep();
  sample();
  render();
};

function endManual(message) {
  if (!histories.manual.active) return;
  manual.forEach(channel => { channel.enabled = false; });
  updateManualTargets();
  sampleManual();
  histories.manual.active = null;
  runListDirty = true;
  log(message);
  render();
}

$("end-manual").onclick = () => endManual("수동 기록 종료");
$("pause").onclick = () => {
  const resume = mode === "paused";
  transition(resume ? "running" : "paused", resume ? "운전 재개" : "운전 일시정지");
  sample();
};
function stopAuto(message) {
  target = idle;
  transition("stopped", message);
  sample();
}
$("stop").onclick = () => stopAuto("운전 정지");

channels.slice(1).forEach((name, i) => $("fault-channel").add(new Option(name, String(i + 1))));
$("fault-kind").onchange = () => {
  $("fault-channel-label").hidden = $("fault-kind").value !== "low-flow";
  if (!testFault) $("fault-status").textContent = "";
};
$("inject-fault").onclick = () => {
  const automatic = mode === "running" || mode === "paused";
  if (testFault || !(automatic || histories.manual.active)) return;
  const kind = $("fault-kind").value;
  const channel = Number($("fault-channel").value);
  if (kind === "low-flow" && target[channel] <= 0) {
    $("fault-status").textContent = "유량 설정값이 0보다 큰 가스 채널을 선택하세요.";
    return;
  }
  const scenario = {
    overheat: "과온",
    "low-flow": `${channels[channel]} 유량 부족`,
    "sensor-loss": "온도 센서 끊김"
  }[kind];
  if (kind === "overheat") measured[0] = Math.max(measured[0], overheatLimit + 50);
  if (kind === "low-flow") measured[channel] = 0;
  testFault = { kind, message: `테스트 알람 · ${scenario}` };
  $("fault-status").textContent = `${testFault.message} · 모의 출력 정지`;
  log(testFault.message);
  if (automatic) {
    sample();
    stopAuto("이상 상황 테스트로 자동 운전 정지");
  } else {
    sampleManual();
    endManual("이상 상황 테스트로 수동 운전 정지");
  }
};
$("clear-fault").onclick = () => {
  if (!testFault) return;
  testFault = null;
  log("테스트 알람 해제");
  $("fault-status").textContent = "테스트 알람을 해제했습니다. 운전을 다시 시작할 수 있습니다.";
  render();
};
function exportMeasurements(filename, samples, automatic) {
  const columns = ["sim_seconds"];
  if (automatic) columns.push("segment", "status");
  columns.push("furnace_sv_c", "furnace_pv_c");
  for (let i = 1; i <= 4; i++) columns.push(`mfc${i}_sv_sccm`, `mfc${i}_pv_sccm`);
  const rows = samples.map(({ time, step, mode, target, measured }) => {
    const prefix = [time.toFixed(2)];
    if (automatic) prefix.push(step, mode);
    const readings = target.flatMap((value, i) => [value.toFixed(2), measured[i]?.toFixed(2) ?? ""]);
    return [...prefix, ...readings].join(",");
  });
  download(filename, [columns.join(","), ...rows].join("\r\n"), "text/csv;charset=utf-8");
}

$("csv").onclick = () => exportMeasurements(`furnace-auto-${histories.auto.selected}.csv`, selectedReadings(histories.auto), true);
$("manual-csv").onclick = () => exportMeasurements(`furnace-manual-${histories.manual.selected}.csv`, selectedReadings(histories.manual), false);
function exportRunList(filename, entries) {
  if (!entries.length) return;
  const rows = [["이름", "운전 종류", "시작 시각", "상태"]];
  for (const { history, run } of entries) rows.push(runListValues(history, run));
  const csv = rows.map(row => row.map(value => {
    const safeValue = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + safeValue.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
  download(filename, "\uFEFF" + csv, "text/csv;charset=utf-8");
}

function checkedEntries() {
  const { entries } = filteredRuns();
  return entries.filter(({ history, run }) => checkedRuns.has(runKey(history, run)));
}

$("run-list-csv").onclick = () => exportRunList("furnace-filtered-runs.csv", filteredRuns().entries);
$("checked-runs-csv").onclick = () => exportRunList("furnace-checked-runs.csv", checkedEntries());
$("history-export").addEventListener("click", event => {
  if (event.target.matches("button:not(:disabled)")) {
    $("history-export").open = false;
    $("history-export").querySelector("summary").focus();
  }
});
$("history-export").addEventListener("keydown", event => {
  if (event.key === "Escape" && $("history-export").open) {
    $("history-export").open = false;
    $("history-export").querySelector("summary").focus();
  }
});
$("run-list-delete").onclick = () => {
  if (editingHistory) return;
  const { entries } = filteredRuns();
  const deletable = entries.filter(({ history, run }) => canDeleteRun(history, run.id));
  if (!deletable.length) return;
  const skipped = entries.length - deletable.length;
  const note = skipped ? `\n진행 중이거나 일시정지된 기록 ${skipped}건은 제외됩니다.` : "";
  if (!window.confirm(`현재 목록에서 운전 기록과 측정 데이터 ${deletable.length}건을 삭제할까요?${note}`)) return;
  changeHistory("run-list-message", async () => {
    await deleteRuns(deletable);
    $("run-list-message").textContent = `운전 기록 ${deletable.length}건을 삭제했습니다.`;
  });
};
$("checked-runs-delete").onclick = () => {
  if (editingHistory) return;
  const selected = checkedEntries().filter(({ history, run }) => canDeleteRun(history, run.id));
  if (!selected.length || !window.confirm(`체크한 운전 기록과 측정 데이터 ${selected.length}건을 삭제할까요?`)) return;
  changeHistory("run-list-message", async () => {
    await deleteRuns(selected);
    $("run-list-message").textContent = `운전 기록 ${selected.length}건을 삭제했습니다.`;
  });
};
$("check-all-runs").onchange = event => {
  checkedRuns.clear();
  if (event.target.checked) {
    for (const key of checkableRuns) checkedRuns.add(key);
  }
  renderRunList();
};
$("series").onchange = () => { syncTrendRangeControls(); renderLegend(); chart(); };
$("chart-source").onchange = () => { showHistory(currentHistory()); render(); };
$("history-run").onchange = () => selectRun(currentHistory(), Number($("history-run").value));
$("run-search").oninput = renderRunList;
$("run-kind-filter").onchange = renderRunList;
$("run-date-from").oninput = renderRunList;
$("run-date-to").oninput = renderRunList;
$("run-management").onsubmit = event => {
  event.preventDefault();
  const name = $("run-name").value.trim();
  if (!name) {
    $("run-message").textContent = "기록 이름을 입력하세요.";
    return;
  }
  manageRun(async (history, run) => {
    const updated = { ...run, name };
    await editHistory(store => store.put(updated, [listKind(history), run.id]));
    run.name = name;
    renderRuns();
    fillRunName();
    $("run-message").textContent = "이름을 저장했습니다.";
  });
};
$("delete-run").onclick = () => {
  const history = currentHistory();
  if (!canDeleteRun(history, history.selected)) return;
  manageRun(async (history, run) => {
    if (!window.confirm(`“${runLabel(history, run)}” 운전 기록을 삭제할까요?`)) return;
    await deleteRuns([{ history, run }]);
    $("run-message").textContent = "기록을 삭제했습니다.";
  });
};
window.addEventListener("resize", chart);
$("remote-control").onclick = () => {
  const panel = $("remote-panel");
  panel.hidden = !panel.hidden;
  $("remote-control").setAttribute("aria-expanded", String(!panel.hidden));
};
window.addEventListener("resize", renderPreview);
$("recipe-preview").ontoggle = renderPreview;
$("recipe").oninput = event => { if (event.target.matches("input")) renderPreview(); };
$("recipe").onchange = event => { if (event.target.matches("select")) renderPreview(); };
$("refresh-preview").onclick = renderPreview;

const workspaceTabs = [...document.querySelectorAll(".workspace-tabs [role=tab]")];

function openWorkspace(tab, focus = false) {
  for (const item of workspaceTabs) {
    const selected = tab === item;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    $(item.getAttribute("aria-controls")).hidden = !selected;
  }
  if (focus) tab.focus();
  if (tab === $("trend-tab")) chart();
  if (tab === $("simulation-tab")) renderPreview();
}

workspaceTabs.forEach((tab, i) => {
  tab.onclick = () => openWorkspace(tab);
  tab.onkeydown = event => {
    const last = workspaceTabs.length - 1;
    const next = {
      ArrowLeft: workspaceTabs[i === 0 ? last : i - 1],
      ArrowRight: workspaceTabs[i === last ? 0 : i + 1],
      Home: workspaceTabs[0], End: workspaceTabs[last]
    }[event.key];
    if (!next) return;
    event.preventDefault();
    openWorkspace(next, true);
  };
});
$("view-trend").onclick = () => openWorkspace($("trend-tab"), true);
if (location.hash === "#history-panel") openWorkspace($("history-tab"));
if (["#overview", "#recipe-panel", "#simulation-panel"].includes(location.hash)) openWorkspace($("simulation-tab"));


function tick() {
  const now = performance.now();
  const seconds = (now - lastTick) / 1000 * Number($("speed").value);
  lastTick = now;
  for (const channel of remoteChannels) {
    const goal = channel.enabled ? channel.value : 0;
    channel.measured = drift(channel.measured, goal, seconds, flowTimeConstant);
  }
  if (mode === "running" || mode === "paused") advance(seconds);
  else {
    approach(seconds);
    if (histories.manual.active && editable()) {
      manualTime += seconds;
      sampleManual();
    }
  }
  render();
}

async function initialize() {
  try {
    await restoreHistory();
  } catch {
    storageError();
  }
  renderRecipe();
  syncTrendRangeControls();
  renderLegend();
  renderRuns();
  fillRunName();
  log("시뮬레이터 시작");
  render();
  $("dashboard").inert = false;
  lastTick = performance.now();
  setInterval(tick, 250);
}

initialize();
