import { auth, db, createGoogleCalendarProvider, GOOGLE_WEB_CLIENT_ID } from "./firebase.js";
import {
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signInWithPopup,
  reauthenticateWithPopup,
  GoogleAuthProvider,
  signOut,
  sendPasswordResetEmail,
  updateProfile,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  collection,
  doc,
  addDoc,
  updateDoc,
  deleteDoc,
  setDoc,
  getDocs,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

let activeUid = null;
const firestoreUnsubs = [];

function userRoot(col) {
  return collection(db, "users", activeUid, col);
}

function userDoc(...path) {
  return doc(db, "users", activeUid, ...path);
}

function addFirestoreUnsub(unsub) {
  firestoreUnsubs.push(unsub);
}

function migratedKey() {
  return `dashboard-firestore-migrated-${activeUid}`;
}

function placeholderRemovedKey() {
  return `dashboard-placeholder-todos-removed-${activeUid}`;
}

function docsToArray(snapshot) {
  return snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
}

async function importCollectionIfEmpty(collectionName, lsKey, transform) {
  const snap = await getDocs(userRoot(collectionName));
  if (!snap.empty) return;

  let items = [];
  try {
    const raw = localStorage.getItem(lsKey);
    if (raw) items = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(items) || items.length === 0) return;

  for (const item of items) {
    const id = item.id || crypto.randomUUID();
    const data = transform(item);
    await setDoc(userDoc(collectionName, id), data);
  }
}

async function migrateLocalStorageToFirestore() {
  if (localStorage.getItem(migratedKey())) return;

  await importCollectionIfEmpty("todos", "aaron-dashboard-todos", (t) => ({
    text: t.text,
    completed: !!t.completed,
    priority: t.priority ?? null,
    dueDate: t.dueDate ?? null,
    createdAt: t.createdAt ?? Date.now(),
  }));

  await importCollectionIfEmpty("quickLinks", "ql-links", (l) => ({
    label: l.label,
    url: l.url,
    createdAt: Date.now(),
  }));

  await importCollectionIfEmpty("assignments", "assign-rows", (a) => ({
    name: a.name,
    deadline: a.deadline ?? null,
    course: a.course ?? "",
    status: a.status ?? "not-started",
    link: a.link ?? null,
  }));

  await importCollectionIfEmpty("assessments", "assess-rows", (a) => ({
    topic: a.topic,
    type: a.type,
    date: a.date ?? null,
    studying: a.studying ?? "Not started",
    notes: a.notes ?? "",
    proficiency: a.proficiency ?? null,
  }));

  await importCollectionIfEmpty("courses", "course-cards", (c) => ({
    name: c.name,
    code: c.code ?? "",
    prof: c.prof ?? "",
    room: c.room ?? "",
    color: c.color,
  }));

  await importCollectionIfEmpty("calendarEvents", "cal-events", (e) => ({
    title: e.title,
    date: e.date,
    time: e.time ?? "",
    category: e.category,
  }));

  localStorage.setItem(migratedKey(), "1");
}

/* ---------------- Navigation / sidebar ---------------- */
const PAGE_TITLES = {
  main: "Main",
  calendar: "Calendar",
  projects: "Projects",
};

const navItems = document.querySelectorAll(".nav-item");
const pageTitle = document.getElementById("pageTitle");
const sidebar = document.getElementById("sidebar");
const menuToggle = document.getElementById("menuToggle");
const pages = document.querySelectorAll(".page");

function showPage(pageId) {
  pages.forEach((p) => {
    const active = p.id === `page-${pageId}`;
    p.hidden = !active;
    p.classList.toggle("is-active", active);
  });
  if (pageId === "calendar") {
    renderCalendar();
    refreshGoogleCalEvents();
    startGcalRefreshTimer();
  } else {
    stopGcalRefreshTimer();
  }
}

navItems.forEach((item) => {
  item.addEventListener("click", (e) => {
    e.preventDefault();
    navItems.forEach((i) => i.classList.remove("is-active"));
    item.classList.add("is-active");
    const pageId = item.dataset.page;
    pageTitle.textContent = PAGE_TITLES[pageId] || "Dashboard";
    showPage(pageId);
    sidebar.classList.remove("is-open");
  });
});

menuToggle.addEventListener("click", () => {
  sidebar.classList.toggle("is-open");
});

/* ---------------- Task manager (Firestore) ---------------- */
const PRIORITY_CYCLE = ["high", "medium", "low", null];
const PRIORITY_LABEL = { high: "HI", medium: "MD", low: "LO" };
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
const SORT_MODES = ["priority", "dueDate", "added"];
const SORT_LABELS = { priority: "Priority", dueDate: "Due Date", added: "Added" };

const todoForm = document.getElementById("todoForm");
const todoInput = document.getElementById("todoInput");
const todoList = document.getElementById("todoList");
const todoEmpty = document.getElementById("todoEmpty");
const todoDoneCount = document.getElementById("todoDoneCount");
const todoProgress = document.getElementById("todoProgress");
const todoProgressBar = document.querySelector(".todo__progress");
const draftPriorityBtn = document.getElementById("draftPriority");
const draftDueDate = document.getElementById("draftDueDate");
const draftDateLabel = document.getElementById("draftDateLabel");
const draftDateBtn = document.getElementById("draftDateBtn");
const todoSortBtn = document.getElementById("todoSort");
const filterBtns = document.querySelectorAll(".todo__filter");

let tasks = [];
let activeFilter = "all";
let sortMode = "priority";
let draftPriority = null;
let draftDue = null;
let knownIds = new Set();

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function makeId() {
  return crypto.randomUUID();
}

const PLACEHOLDER_TODO_TEXTS = new Set([
  "Review quarterly notes",
  "Send follow-up email",
  "Archive old project files",
]);

async function removePlaceholderTodos() {
  if (localStorage.getItem(placeholderRemovedKey())) return;
  const snap = await getDocs(userRoot("todos"));
  await Promise.all(
    snap.docs
      .filter((d) => PLACEHOLDER_TODO_TEXTS.has(d.data().text))
      .map((d) => deleteDoc(d.ref))
  );
  localStorage.setItem(placeholderRemovedKey(), "1");
}

function formatDueDate(iso) {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function dueStatus(iso, completed) {
  if (!iso || completed) return null;
  const due = new Date(iso + "T00:00:00").getTime();
  const today = startOfToday().getTime();
  if (due < today) return "overdue";
  if (due === today) return "today";
  return "future";
}

function isOverdue(task) {
  return dueStatus(task.dueDate, task.completed) === "overdue";
}

function nextPriority(current) {
  const idx = PRIORITY_CYCLE.indexOf(current ?? null);
  return PRIORITY_CYCLE[(idx + 1) % PRIORITY_CYCLE.length];
}

function priorityLabel(p) {
  return p ? PRIORITY_LABEL[p] : "—";
}

function applyFilter(list) {
  switch (activeFilter) {
    case "active": return list.filter((t) => !t.completed);
    case "done": return list.filter((t) => t.completed);
    case "overdue": return list.filter((t) => isOverdue(t));
    default: return list;
  }
}

function sortTasks(list) {
  const incomplete = list.filter((t) => !t.completed);
  const complete = list.filter((t) => t.completed);

  const cmp = (a, b) => {
    if (sortMode === "priority") {
      const ra = PRIORITY_RANK[a.priority] ?? 3;
      const rb = PRIORITY_RANK[b.priority] ?? 3;
      return ra - rb || a.createdAt - b.createdAt;
    }
    if (sortMode === "dueDate") {
      if (!a.dueDate && !b.dueDate) return a.createdAt - b.createdAt;
      if (!a.dueDate) return 1;
      if (!b.dueDate) return -1;
      return a.dueDate.localeCompare(b.dueDate) || a.createdAt - b.createdAt;
    }
    return a.createdAt - b.createdAt;
  };

  return [...incomplete.sort(cmp), ...complete.sort(cmp)];
}

function updateDraftPriorityUI() {
  draftPriorityBtn.textContent = priorityLabel(draftPriority);
  draftPriorityBtn.className = "todo__meta-priority";
  if (draftPriority) draftPriorityBtn.classList.add(`is-${draftPriority}`);
}

function updateDraftDateUI() {
  draftDateLabel.textContent = draftDue ? formatDueDate(draftDue) : "";
}

function resetDraft() {
  draftPriority = null;
  draftDue = null;
  draftDueDate.value = "";
  updateDraftPriorityUI();
  updateDraftDateUI();
}

async function confirmTask() {
  const text = todoInput.value.trim();
  if (!text) return;
  const id = makeId();
  await setDoc(userDoc("todos", id), {
    text,
    completed: false,
    priority: draftPriority,
    dueDate: draftDue,
    createdAt: Date.now(),
  });
  todoInput.value = "";
  resetDraft();
  todoInput.focus();
}

function openDatePicker(input) {
  if (typeof input.showPicker === "function") {
    input.showPicker();
  } else {
    input.click();
  }
}

function render() {
  const done = tasks.filter((t) => t.completed).length;
  const total = tasks.length;
  const pct = total ? Math.round((done / total) * 100) : 0;

  todoDoneCount.textContent = `${done} / ${total} done`;
  todoProgress.style.width = `${pct}%`;
  todoProgressBar.setAttribute("aria-valuenow", String(pct));
  todoSortBtn.textContent = `Sort ↕ · ${SORT_LABELS[sortMode]}`;

  const visible = sortTasks(applyFilter(tasks));
  todoList.innerHTML = "";

  visible.forEach((task, index) => {
    const isNew = !knownIds.has(task.id);
    const status = dueStatus(task.dueDate, task.completed);
    const li = document.createElement("li");
    li.className = "todo-item";
    if (task.completed) li.classList.add("is-done");
    if (status === "overdue") li.classList.add("is-overdue");
    if (isNew) li.classList.add("is-entering");
    li.style.animationDelay = `${index * 40}ms`;

    const checkLabel = document.createElement("label");
    checkLabel.className = "todo-item__check";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = task.completed;
    checkbox.addEventListener("change", () => {
      updateDoc(userDoc("todos", task.id), { completed: checkbox.checked });
    });
    const circle = document.createElement("span");
    circle.className = "todo-item__check-circle";
    checkLabel.append(checkbox, circle);

    const text = document.createElement("span");
    text.className = "todo-item__text";
    text.textContent = task.text;

    const priority = document.createElement("button");
    priority.type = "button";
    priority.className = "todo-item__priority";
    if (task.priority) {
      priority.classList.add(`is-${task.priority}`);
      priority.textContent = PRIORITY_LABEL[task.priority];
    }
    priority.setAttribute("aria-label", "Cycle priority");
    priority.addEventListener("click", () => {
      updateDoc(userDoc("todos", task.id), {
        priority: nextPriority(task.priority),
      });
    });

    if (task.dueDate) {
      const dateSpan = document.createElement("span");
      dateSpan.className = "todo-item__date";
      if (status) dateSpan.classList.add(`is-${status}`);
      dateSpan.textContent = formatDueDate(task.dueDate);
      li.append(checkLabel, text, priority, dateSpan);
    } else {
      li.append(checkLabel, text, priority);
    }

    const dateBtn = document.createElement("button");
    dateBtn.type = "button";
    dateBtn.className = "todo-item__date-btn";
    dateBtn.setAttribute("aria-label", "Set due date");
    dateBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><rect x="1" y="2" width="10" height="9" stroke="currentColor" stroke-width="1"/><path d="M1 5h10M4 1v2M8 1v2" stroke="currentColor" stroke-width="1"/></svg>`;
    const dateInput = document.createElement("input");
    dateInput.type = "date";
    dateInput.className = "todo__date-input";
    dateInput.value = task.dueDate || "";
    dateInput.addEventListener("change", () => {
      updateDoc(userDoc("todos", task.id), {
        dueDate: dateInput.value || null,
      });
    });
    dateBtn.addEventListener("click", () => openDatePicker(dateInput));
    li.appendChild(dateBtn);

    const del = document.createElement("button");
    del.className = "todo-item__delete";
    del.type = "button";
    del.setAttribute("aria-label", "Delete task");
    del.textContent = "✕";
    del.addEventListener("click", () => {
      if (!confirm("Delete this item?")) return;
      li.classList.add("is-removing");
      li.addEventListener(
        "animationend",
        () => deleteDoc(userDoc("todos", task.id)),
        { once: true }
      );
    });
    li.appendChild(del);

    todoList.appendChild(li);
  });

  knownIds = new Set(tasks.map((t) => t.id));
  const showEmpty = visible.length === 0;
  todoEmpty.hidden = !showEmpty;
  todoList.hidden = showEmpty;
}

todoForm.addEventListener("submit", (e) => {
  e.preventDefault();
  confirmTask();
});

todoInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    todoInput.value = "";
    resetDraft();
    todoInput.blur();
  }
});

draftPriorityBtn.addEventListener("click", () => {
  draftPriority = nextPriority(draftPriority);
  updateDraftPriorityUI();
});

draftDueDate.addEventListener("change", () => {
  draftDue = draftDueDate.value || null;
  updateDraftDateUI();
});

draftDateBtn.addEventListener("click", (e) => {
  if (e.target === draftDueDate) return;
  e.preventDefault();
  openDatePicker(draftDueDate);
});

filterBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    activeFilter = btn.dataset.filter;
    filterBtns.forEach((b) => {
      const on = b === btn;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", String(on));
    });
    render();
  });
});

todoSortBtn.addEventListener("click", () => {
  const idx = SORT_MODES.indexOf(sortMode);
  sortMode = SORT_MODES[(idx + 1) % SORT_MODES.length];
  render();
});

/* ---------------- Cover image (Firestore) ---------------- */
const cover = document.querySelector(".cover");
const coverImg = document.querySelector(".cover__img");
const coverInput = document.getElementById("coverInput");

const DEFAULT_COVER = "/Madison%20Notion.png";
const LEGACY_DEFAULT_COVER =
  "https://images.unsplash.com/photo-1551434678-e076c223a692?auto=format&fit=crop&w=1600&q=80";

const MAX_COVER_BYTES = 900 * 1024;

function revealCover() {
  coverImg.classList.add("is-loaded");
  cover.classList.add("is-ready");
}

coverImg.addEventListener("load", revealCover);

coverImg.addEventListener("error", () => {
  if (coverImg.getAttribute("src") !== DEFAULT_COVER) {
    setCover(DEFAULT_COVER);
  } else {
    revealCover();
  }
});

setTimeout(revealCover, 4000);

function setCover(src) {
  if (coverImg.getAttribute("src") === src) return;
  coverImg.classList.remove("is-loaded");
  coverImg.src = src;
}

coverInput.addEventListener("change", async () => {
  const file = coverInput.files?.[0];
  if (!file) return;

  const dataUrl = await fileToDataUrl(file);
  if (dataUrl.length > MAX_COVER_BYTES) {
    alert(
      "That image is too large to store in Firestore (max ~900 KB). Please pick a smaller image."
    );
    coverInput.value = "";
    return;
  }

  setCover(dataUrl);
  await setDoc(userDoc("settings", "cover"), { dataUrl, updatedAt: serverTimestamp() });
  coverInput.value = "";
});

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/* ---------------- Live clock ---------------- */
function formatClock(date, timezone) {
  const opts = { timeZone: timezone, hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true };
  const parts = new Intl.DateTimeFormat("en-US", opts).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";

  const h = get("hour");
  const m = get("minute");
  const s = get("second");
  const ampm = get("dayPeriod").toUpperCase();

  const dateOpts = { timeZone: timezone, weekday: "short", month: "short", day: "numeric" };
  const dateStr = new Intl.DateTimeFormat("en-US", dateOpts).format(date);

  return { time: `${h}:${m}:${s}`, ampm, date: dateStr };
}

function updateClock() {
  const now = new Date();

  const home = formatClock(now, homeTimezone);
  document.getElementById("clockTimeSD").textContent = home.time;
  document.getElementById("clockAmpmSD").textContent = home.ampm;
  document.getElementById("clockDateSD").textContent = home.date;

  const msn = formatClock(now, "America/Chicago");
  document.getElementById("clockTimeMSN").textContent = msn.time;
  document.getElementById("clockAmpmMSN").textContent = msn.ampm;
  document.getElementById("clockDateMSN").textContent = msn.date;
}

const HOME_CLOCK_DEFAULTS = {
  city: "San Diego",
  timezone: "America/Los_Angeles",
  lat: 32.7157,
  lon: -117.1611,
};

let homeCityName = HOME_CLOCK_DEFAULTS.city;
let homeTimezone = HOME_CLOCK_DEFAULTS.timezone;
let homeLat = HOME_CLOCK_DEFAULTS.lat;
let homeLon = HOME_CLOCK_DEFAULTS.lon;

function applyHomeClock(data) {
  homeCityName = data.city ?? HOME_CLOCK_DEFAULTS.city;
  homeTimezone = data.timezone ?? HOME_CLOCK_DEFAULTS.timezone;
  homeLat = data.lat ?? HOME_CLOCK_DEFAULTS.lat;
  homeLon = data.lon ?? HOME_CLOCK_DEFAULTS.lon;
  document.getElementById("clockLabelHome").textContent = homeCityName;
  updateClock();
  fetchHomeWeather();
}

async function loadHomeClockSettings() {
  if (!activeUid) {
    applyHomeClock(HOME_CLOCK_DEFAULTS);
    return;
  }
  const snap = await getDoc(userDoc("settings", "homeClock"));
  applyHomeClock(snap.exists() ? snap.data() : HOME_CLOCK_DEFAULTS);
}

async function geocodeCity(name) {
  const url =
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1`;
  const res = await fetch(url);
  const data = await res.json();
  const result = data.results?.[0];
  if (!result) return null;
  return {
    city: result.name,
    timezone: result.timezone,
    lat: result.latitude,
    lon: result.longitude,
  };
}

function hideClockEditForm() {
  document.getElementById("clockEditForm").hidden = true;
  document.getElementById("clockCityError").hidden = true;
}

async function saveHomeCity() {
  const input = document.getElementById("clockCityInput");
  const saveBtn = document.getElementById("clockCitySave");
  const errorEl = document.getElementById("clockCityError");
  const query = input.value.trim();
  if (!query) return;

  errorEl.hidden = true;
  saveBtn.disabled = true;
  saveBtn.textContent = "Searching…";

  try {
    const resolved = await geocodeCity(query);
    if (!resolved) {
      errorEl.textContent = "City not found — try a different name.";
      errorEl.hidden = false;
      return;
    }

    await setDoc(userDoc("settings", "homeClock"), resolved);
    applyHomeClock(resolved);
    hideClockEditForm();
  } catch {
    errorEl.textContent = "City lookup failed — try again.";
    errorEl.hidden = false;
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Save";
  }
}

document.getElementById("clockEditHome").addEventListener("click", () => {
  const form = document.getElementById("clockEditForm");
  const input = document.getElementById("clockCityInput");
  form.hidden = false;
  input.value = homeCityName;
  document.getElementById("clockCityError").hidden = true;
  input.focus();
});

document.getElementById("clockCityCancel").addEventListener("click", () => {
  hideClockEditForm();
  document.getElementById("clockCityInput").value = homeCityName;
});

document.getElementById("clockCitySave").addEventListener("click", saveHomeCity);

document.getElementById("clockCityInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    saveHomeCity();
  }
  if (e.key === "Escape") {
    document.getElementById("clockCityCancel").click();
  }
});

updateClock();
setInterval(updateClock, 1000);

/* ---------------- Weather (Open-Meteo, no API key) ---------------- */
const MADISON_WEATHER = { lat: 43.0731, lon: -89.4012, el: "weatherMSN" };

const WMO_ICON = {
  0: "☀️",
  1: "🌤️",
  2: "⛅",
  3: "☁️",
  45: "🌫️",
  48: "🌫️",
  51: "🌦️",
  53: "🌦️",
  55: "🌧️",
  61: "🌧️",
  63: "🌧️",
  65: "🌧️",
  71: "🌨️",
  73: "🌨️",
  75: "❄️",
  80: "🌦️",
  81: "🌧️",
  82: "⛈️",
  95: "⛈️",
  96: "⛈️",
  99: "⛈️",
};

async function fetchWeatherAt(lat, lon, elId) {
  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,weathercode` +
    `&daily=temperature_2m_max,temperature_2m_min` +
    `&temperature_unit=fahrenheit` +
    `&wind_speed_unit=mph` +
    `&forecast_days=1` +
    `&timezone=auto`;

  try {
    const res = await fetch(url);
    const data = await res.json();

    const temp = Math.round(data.current.temperature_2m);
    const code = data.current.weathercode;
    const hi = Math.round(data.daily.temperature_2m_max[0]);
    const lo = Math.round(data.daily.temperature_2m_min[0]);
    const icon = WMO_ICON[code] ?? "🌡️";

    document.getElementById(elId).innerHTML =
      `${icon} ${temp}°F &nbsp;<span class="weather__range">↑${hi}° ↓${lo}°</span>`;
  } catch {
    document.getElementById(elId).textContent = "—";
  }
}

function fetchHomeWeather() {
  return fetchWeatherAt(homeLat, homeLon, "weatherSD");
}

function fetchMadisonWeather() {
  return fetchWeatherAt(MADISON_WEATHER.lat, MADISON_WEATHER.lon, MADISON_WEATHER.el);
}

function loadWeather() {
  fetchHomeWeather();
  fetchMadisonWeather();
}

loadWeather();
setInterval(loadWeather, 15 * 60 * 1000);

/* ---------------- Bucky's Tips (rotating) ---------------- */
const BUCKY_TIPS = [
  "On, Wisconsin! Start your study session with your hardest subject — Bascom Hill wasn't climbed in a day.",
  "The Terrace opens when you need it most. Take a 15-minute break and come back sharper.",
  "Review notes within 24 hours of lecture — Memorial Library energy, dorm room results.",
  "Use the Pomodoro technique: 25 minutes on, 5 off. Bucky approves of structured sprints.",
  "Office hours aren't just for struggling — they're the cheat code most students skip.",
  "Sleep beats cramming. A well-rested Badger remembers more than an all-nighter ever will.",
  "Teach a concept to a friend at the Union. If you can explain it, you know it.",
  "Check Canvas before bed. Tomorrow-you will thank tonight-you for staying ahead.",
  "One assignment at a time. The semester is a marathon down State Street, not a sprint.",
  "You've got this. Forward!",
];

let buckyTipIndex = Math.floor(Math.random() * BUCKY_TIPS.length);

function showBuckyTip() {
  document.getElementById("buckyText").textContent = `"${BUCKY_TIPS[buckyTipIndex]}"`;
}

function nextBuckyTip() {
  buckyTipIndex = (buckyTipIndex + 1) % BUCKY_TIPS.length;
  showBuckyTip();
}

showBuckyTip();
document.getElementById("buckyNext").addEventListener("click", nextBuckyTip);
setInterval(nextBuckyTip, 45000);

/* ---------------- Quick links (Firestore) ---------------- */
const qlList = document.getElementById("qlList");
const qlForm = document.getElementById("qlForm");
const qlName = document.getElementById("qlName");
const qlUrl = document.getElementById("qlUrl");

let quickLinks = [];

function renderQuickLinks() {
  qlList.innerHTML = "";
  quickLinks.forEach((link) => {
    const li = document.createElement("li");
    li.className = "ql-item";
    const a = document.createElement("a");
    a.href = link.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = link.label;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ql-item__del";
    del.setAttribute("aria-label", "Delete link");
    del.textContent = "✕";
    del.addEventListener("click", () => {
      if (!confirm("Delete this item?")) return;
      deleteDoc(userDoc("quickLinks", link.id));
    });
    li.append(a, del);
    qlList.appendChild(li);
  });
}

document.getElementById("qlAdd").addEventListener("click", () => {
  qlForm.hidden = false;
  qlName.focus();
});

document.getElementById("qlCancel").addEventListener("click", () => {
  qlForm.hidden = true;
  qlName.value = "";
  qlUrl.value = "";
});

qlForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const label = qlName.value.trim();
  const url = qlUrl.value.trim();
  if (!label || !url) return;
  await addDoc(userRoot("quickLinks"), { label, url, createdAt: Date.now() });
  qlForm.hidden = true;
  qlName.value = "";
  qlUrl.value = "";
});

/* ---------------- Assignment tracker (Firestore) ---------------- */
const ASSIGN_STATUS_CYCLE = ["not-started", "in-progress", "done"];
const ASSIGN_STATUS_LABEL = {
  "not-started": "Not started",
  "in-progress": "In progress",
  done: "Done",
};

const assignBody = document.getElementById("assignBody");
const assignEmpty = document.getElementById("assignEmpty");
const assignForm = document.getElementById("assignForm");
let assignView = "todo";
let assignments = [];

function daysLeft(deadline) {
  if (!deadline) return null;
  const due = new Date(deadline + "T00:00:00");
  return Math.ceil((due - startOfToday()) / 86400000);
}

function daysLeftChip(days) {
  if (days === null) return { text: "—", cls: "ok" };
  if (days < 0) return { text: "Overdue", cls: "overdue" };
  if (days === 0) return { text: "Today", cls: "overdue" };
  if (days <= 3) return { text: `${days}d`, cls: "soon" };
  return { text: `${days}d`, cls: "ok" };
}

function filterAssignments(rows) {
  switch (assignView) {
    case "todo":
      return rows.filter((r) => r.status !== "done");
    case "duesoon":
      return rows.filter((r) => {
        if (r.status === "done") return false;
        const d = daysLeft(r.deadline);
        return d !== null && d >= 0 && d <= 7;
      });
    case "done":
      return rows.filter((r) => r.status === "done");
    default:
      return rows;
  }
}

function nextAssignStatus(current) {
  const idx = ASSIGN_STATUS_CYCLE.indexOf(current);
  return ASSIGN_STATUS_CYCLE[(idx + 1) % ASSIGN_STATUS_CYCLE.length];
}

function renderAssignments() {
  const rows = filterAssignments(assignments);
  assignBody.innerHTML = "";

  rows.forEach((row) => {
    const tr = document.createElement("tr");
    const days = daysLeft(row.deadline);
    const chip = daysLeftChip(days);
    if (chip.cls === "overdue") tr.style.background = "rgba(197,5,12,.04)";

    const nameTd = document.createElement("td");
    nameTd.textContent = row.name;

    const deadlineTd = document.createElement("td");
    deadlineTd.textContent = row.deadline ? formatDueDate(row.deadline) : "—";

    const daysTd = document.createElement("td");
    const daysSpan = document.createElement("span");
    daysSpan.className = `days-chip ${chip.cls}`;
    daysSpan.textContent = chip.text;
    daysTd.appendChild(daysSpan);

    const courseTd = document.createElement("td");
    courseTd.textContent = row.course || "—";

    const statusTd = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `status-badge ${row.status}`;
    badge.textContent = ASSIGN_STATUS_LABEL[row.status];
    badge.addEventListener("click", () => {
      updateDoc(userDoc("assignments", row.id), {
        status: nextAssignStatus(row.status),
      });
    });
    statusTd.appendChild(badge);

    const linkTd = document.createElement("td");
    if (row.link) {
      const a = document.createElement("a");
      a.className = "tracker__link";
      a.href = row.link;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = "Open";
      linkTd.appendChild(a);
    } else {
      linkTd.textContent = "—";
    }

    const delTd = document.createElement("td");
    const del = document.createElement("button");
    del.type = "button";
    del.className = "row-del";
    del.setAttribute("aria-label", "Delete assignment");
    del.textContent = "✕";
    del.addEventListener("click", () => {
      if (!confirm("Delete this item?")) return;
      deleteDoc(userDoc("assignments", row.id));
    });
    delTd.appendChild(del);

    tr.append(nameTd, deadlineTd, daysTd, courseTd, statusTd, linkTd, delTd);
    assignBody.appendChild(tr);
  });

  const empty = rows.length === 0;
  assignBody.hidden = empty;
  assignEmpty.hidden = !empty;
}

document.getElementById("assignAdd").addEventListener("click", () => {
  assignForm.hidden = !assignForm.hidden;
});

document.getElementById("af-cancel").addEventListener("click", () => {
  assignForm.hidden = true;
});

document.getElementById("af-save").addEventListener("click", async () => {
  const name = document.getElementById("af-name").value.trim();
  const deadline = document.getElementById("af-date").value;
  const course = document.getElementById("af-course").value.trim();
  const status = document.getElementById("af-status").value;
  const link = document.getElementById("af-link").value.trim();
  if (!name) return;

  await setDoc(userDoc("assignments", crypto.randomUUID()), {
    name,
    deadline: deadline || null,
    course,
    status,
    link: link || null,
  });
  assignForm.hidden = true;
  document.getElementById("af-name").value = "";
  document.getElementById("af-date").value = "";
  document.getElementById("af-course").value = "";
  document.getElementById("af-status").value = "not-started";
  document.getElementById("af-link").value = "";
});

document.querySelectorAll("#assignmentTracker .tracker__view").forEach((btn) => {
  btn.addEventListener("click", () => {
    assignView = btn.dataset.view;
    document.querySelectorAll("#assignmentTracker .tracker__view").forEach((b) => {
      b.classList.toggle("is-active", b === btn);
    });
    renderAssignments();
  });
});

/* ---------------- Assessment tracker (Firestore) ---------------- */
const STUDYING_CYCLE = ["Not started", "In progress", "Done"];
const STUDYING_CLASS = {
  "Not started": "not-started",
  "In progress": "in-progress",
  Done: "done",
};

const assessBody = document.getElementById("assessBody");
const assessEmpty = document.getElementById("assessEmpty");
const assessForm = document.getElementById("assessForm");
let assessView = "upcoming";
let assessments = [];

function filterAssessments(rows) {
  switch (assessView) {
    case "upcoming":
      return rows.filter((r) => {
        if (!r.date) return false;
        return new Date(r.date + "T00:00:00") >= startOfToday();
      });
    case "done":
      return rows.filter((r) => r.studying === "Done");
    default:
      return rows;
  }
}

function nextStudying(current) {
  const idx = STUDYING_CYCLE.indexOf(current);
  return STUDYING_CYCLE[(idx + 1) % STUDYING_CYCLE.length];
}

function renderAssessments() {
  const rows = filterAssessments(assessments);
  assessBody.innerHTML = "";

  rows.forEach((row) => {
    const tr = document.createElement("tr");

    const topicTd = document.createElement("td");
    topicTd.textContent = row.topic;

    const typeTd = document.createElement("td");
    const typeBadge = document.createElement("span");
    typeBadge.className = "type-badge";
    typeBadge.textContent = row.type;
    typeTd.appendChild(typeBadge);

    const dateTd = document.createElement("td");
    dateTd.textContent = row.date ? formatDueDate(row.date) : "—";

    const studyingTd = document.createElement("td");
    const studyingBadge = document.createElement("span");
    studyingBadge.className = `status-badge ${STUDYING_CLASS[row.studying]}`;
    studyingBadge.textContent = row.studying;
    studyingBadge.addEventListener("click", () => {
      updateDoc(userDoc("assessments", row.id), {
        studying: nextStudying(row.studying),
      });
    });
    studyingTd.appendChild(studyingBadge);

    const notesTd = document.createElement("td");
    notesTd.textContent = row.notes || "—";

    const profTd = document.createElement("td");
    if (row.proficiency) {
      const profBadge = document.createElement("span");
      profBadge.className = `prof-badge ${row.proficiency}`;
      profBadge.textContent = row.proficiency;
      profTd.appendChild(profBadge);
    } else {
      profTd.textContent = "—";
    }

    const delTd = document.createElement("td");
    const del = document.createElement("button");
    del.type = "button";
    del.className = "row-del";
    del.setAttribute("aria-label", "Delete assessment");
    del.textContent = "✕";
    del.addEventListener("click", () => {
      if (!confirm("Delete this item?")) return;
      deleteDoc(userDoc("assessments", row.id));
    });
    delTd.appendChild(del);

    tr.append(topicTd, typeTd, dateTd, studyingTd, notesTd, profTd, delTd);
    assessBody.appendChild(tr);
  });

  const empty = rows.length === 0;
  assessBody.hidden = empty;
  assessEmpty.hidden = !empty;
}

document.getElementById("assessAdd").addEventListener("click", () => {
  assessForm.hidden = !assessForm.hidden;
});

document.getElementById("asf-cancel").addEventListener("click", () => {
  assessForm.hidden = true;
});

document.getElementById("asf-save").addEventListener("click", async () => {
  const topic = document.getElementById("asf-topic").value.trim();
  const type = document.getElementById("asf-type").value;
  const date = document.getElementById("asf-date").value;
  const studying = document.getElementById("asf-studying").value;
  const notes = document.getElementById("asf-notes").value.trim();
  const proficiency = document.getElementById("asf-prof").value;
  if (!topic) return;

  await setDoc(userDoc("assessments", crypto.randomUUID()), {
    topic,
    type,
    date: date || null,
    studying,
    notes,
    proficiency: proficiency || null,
  });
  assessForm.hidden = true;
  document.getElementById("asf-topic").value = "";
  document.getElementById("asf-type").value = "Test";
  document.getElementById("asf-date").value = "";
  document.getElementById("asf-studying").value = "Not started";
  document.getElementById("asf-notes").value = "";
  document.getElementById("asf-prof").value = "";
});

document.querySelectorAll("#assessmentTracker .tracker__view").forEach((btn) => {
  btn.addEventListener("click", () => {
    assessView = btn.dataset.view;
    document.querySelectorAll("#assessmentTracker .tracker__view").forEach((b) => {
      b.classList.toggle("is-active", b === btn);
    });
    renderAssessments();
  });
});

/* ---------------- Courses (Firestore) ---------------- */
const COURSE_COLORS = [
  { bg: "#fff0f0", border: "#f5c0c0", text: "#9b0000" },
  { bg: "#fff8ed", border: "#f5dfa0", text: "#7a5500" },
  { bg: "#f0f7ff", border: "#b8d4f5", text: "#1a4a80" },
  { bg: "#f0fff4", border: "#a8e0b8", text: "#1a5c30" },
  { bg: "#f8f0ff", border: "#d4b8f5", text: "#4a1a80" },
  { bg: "#fff0f8", border: "#f5b8e0", text: "#7a0050" },
];

let courses = [];

function renderCourses() {
  const grid = document.getElementById("coursesGrid");
  const empty = document.getElementById("coursesEmpty");
  grid.innerHTML = "";

  courses.forEach((c) => {
    const card = document.createElement("div");
    card.className = "course-card";
    card.style.cssText = `--card-bg:${c.color.bg}; --card-border:${c.color.border}; --card-text:${c.color.text}`;
    card.innerHTML = `
      <div class="course-card__code">${c.code || ""}</div>
      <div class="course-card__name">${c.name}</div>
      <div class="course-card__meta">
        ${c.prof ? `<span class="course-card__row"><svg width="11" height="11" viewBox="0 0 12 12" fill="none"><circle cx="6" cy="4" r="2.5" stroke="currentColor" stroke-width="1.2"/><path d="M2 10c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>${c.prof}</span>` : ""}
        ${c.room ? `<span class="course-card__row"><svg width="11" height="11" viewBox="0 0 12 12" fill="none"><rect x="1" y="2" width="10" height="8" rx="1" stroke="currentColor" stroke-width="1.2"/><path d="M4 2V1M8 2V1M1 5h10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>${c.room}</span>` : ""}
      </div>
      <button class="course-card__del" data-id="${c.id}" aria-label="Delete course">✕</button>
    `;
    card.querySelector(".course-card__del").addEventListener("click", () => {
      if (!confirm("Delete this item?")) return;
      deleteDoc(userDoc("courses", c.id));
    });
    grid.appendChild(card);
  });

  empty.hidden = courses.length > 0;
  grid.hidden = courses.length === 0;

  let dl = document.getElementById("course-options");
  if (!dl) {
    dl = document.createElement("datalist");
    dl.id = "course-options";
    document.body.appendChild(dl);
    document.getElementById("af-course").setAttribute("list", "course-options");
  }
  dl.innerHTML = courses
    .map((c) => `<option value="${c.name}${c.code ? " — " + c.code : ""}">`)
    .join("");
}

document.getElementById("courseAdd").addEventListener("click", () => {
  document.getElementById("courseForm").hidden = false;
});

document.getElementById("cf-cancel").addEventListener("click", () => {
  document.getElementById("courseForm").hidden = true;
});

document.getElementById("cf-save").addEventListener("click", async () => {
  const name = document.getElementById("cf-name").value.trim();
  if (!name) return;
  await setDoc(userDoc("courses", crypto.randomUUID()), {
    name,
    code: document.getElementById("cf-code").value.trim(),
    prof: document.getElementById("cf-prof").value.trim(),
    room: document.getElementById("cf-room").value.trim(),
    color: COURSE_COLORS[courses.length % COURSE_COLORS.length],
  });
  ["cf-name", "cf-code", "cf-prof", "cf-room"].forEach((id) => {
    document.getElementById(id).value = "";
  });
  document.getElementById("courseForm").hidden = true;
});

/* ---------------- GPA tracker (Firestore) ---------------- */
const GRADE_POINTS = {
  A: 4.0,
  AB: 3.5,
  B: 3.0,
  BC: 2.5,
  C: 2.0,
  D: 1.0,
  F: 0.0,
};

function getCurrentSemester() {
  const now = new Date();
  const month = now.getMonth();
  const year = now.getFullYear();
  if (month >= 8) return `Fall ${year}`;
  if (month >= 5) return `Summer ${year}`;
  return `Spring ${year}`;
}

const gpaBody = document.getElementById("gpaBody");
const gpaEmpty = document.getElementById("gpaEmpty");
const gpaSemesterSelect = document.getElementById("gpaSemesterSelect");
let gpaEntries = [];
let gpaViewSemester = getCurrentSemester();

function gradeToPoints(grade) {
  return GRADE_POINTS[String(grade).toUpperCase()] ?? null;
}

function calcGpa(entries) {
  let totalPts = 0;
  let totalCredits = 0;
  for (const e of entries) {
    const pts = gradeToPoints(e.grade);
    const credits = Number(e.credits);
    if (pts === null || !credits || credits <= 0) continue;
    totalPts += pts * credits;
    totalCredits += credits;
  }
  if (totalCredits === 0) return { gpa: null, credits: 0 };
  return { gpa: totalPts / totalCredits, credits: totalCredits };
}

function formatGpa(gpa) {
  if (gpa === null) return "—";
  return gpa.toFixed(2);
}

function gradeClass(grade) {
  const pts = gradeToPoints(grade);
  if (pts === null) return "";
  if (pts >= 3.5) return "gpa-grade--high";
  if (pts >= 2.5) return "gpa-grade--mid";
  return "gpa-grade--low";
}

function updateGpaSemesterSelect() {
  const semesters = [...new Set(gpaEntries.map((e) => e.semester).filter(Boolean))];
  const current = getCurrentSemester();
  if (!semesters.includes(current)) semesters.unshift(current);
  semesters.sort().reverse();

  if (!semesters.includes(gpaViewSemester)) {
    gpaViewSemester = semesters[0] || current;
  }

  gpaSemesterSelect.innerHTML = semesters
    .map((s) => `<option value="${s}"${s === gpaViewSemester ? " selected" : ""}>${s}</option>`)
    .join("");
}

function updateGpaCourseDatalist() {
  const dl = document.getElementById("gpa-course-options");
  if (!dl) return;
  dl.innerHTML = courses
    .map((c) => `<option value="${c.name}${c.code ? " — " + c.code : ""}">`)
    .join("");
}

function renderGpa() {
  updateGpaSemesterSelect();

  const semesterEntries = gpaEntries.filter((e) => e.semester === gpaViewSemester);
  const semesterCalc = calcGpa(semesterEntries);
  const cumulativeCalc = calcGpa(gpaEntries);

  document.getElementById("gpaSemesterVal").textContent = formatGpa(semesterCalc.gpa);
  document.getElementById("gpaSemesterMeta").textContent =
    semesterCalc.credits > 0
      ? `${gpaViewSemester} · ${semesterCalc.credits} credits`
      : gpaViewSemester;
  document.getElementById("gpaCumulativeVal").textContent = formatGpa(cumulativeCalc.gpa);
  document.getElementById("gpaCumulativeMeta").textContent =
    cumulativeCalc.credits > 0 ? `${cumulativeCalc.credits} total credits` : "0 credits";

  gpaBody.innerHTML = "";
  const sorted = [...gpaEntries].sort((a, b) => {
    if (a.semester !== b.semester) return (b.semester || "").localeCompare(a.semester || "");
    return (a.courseName || "").localeCompare(b.courseName || "");
  });

  sorted.forEach((row) => {
    const pts = gradeToPoints(row.grade);
    const credits = Number(row.credits);
    const tr = document.createElement("tr");

    const courseTd = document.createElement("td");
    courseTd.textContent = row.courseName;

    const creditsTd = document.createElement("td");
    creditsTd.textContent = credits || "—";

    const gradeTd = document.createElement("td");
    const gradeSpan = document.createElement("span");
    gradeSpan.className = `gpa-grade ${gradeClass(row.grade)}`;
    gradeSpan.textContent = row.grade;
    gradeTd.appendChild(gradeSpan);

    const semesterTd = document.createElement("td");
    semesterTd.textContent = row.semester || "—";

    const pointsTd = document.createElement("td");
    pointsTd.textContent =
      pts !== null && credits ? (pts * credits).toFixed(1) : "—";

    const delTd = document.createElement("td");
    const del = document.createElement("button");
    del.type = "button";
    del.className = "row-del";
    del.setAttribute("aria-label", "Delete grade");
    del.textContent = "✕";
    del.addEventListener("click", () => {
      if (!confirm("Delete this item?")) return;
      deleteDoc(userDoc("gpaEntries", row.id));
    });
    delTd.appendChild(del);

    tr.append(courseTd, creditsTd, gradeTd, semesterTd, pointsTd, delTd);
    gpaBody.appendChild(tr);
  });

  const empty = gpaEntries.length === 0;
  gpaBody.hidden = empty;
  gpaEmpty.hidden = !empty;
}

gpaSemesterSelect.addEventListener("change", () => {
  gpaViewSemester = gpaSemesterSelect.value;
  renderGpa();
});

document.getElementById("gpaAdd").addEventListener("click", () => {
  const form = document.getElementById("gpaForm");
  form.hidden = !form.hidden;
  if (!form.hidden) {
    document.getElementById("gf-semester").value = gpaViewSemester || getCurrentSemester();
    document.getElementById("gf-course").focus();
  }
});

document.getElementById("gf-cancel").addEventListener("click", () => {
  document.getElementById("gpaForm").hidden = true;
});

document.getElementById("gf-save").addEventListener("click", async () => {
  const courseName = document.getElementById("gf-course").value.trim();
  const credits = parseFloat(document.getElementById("gf-credits").value);
  const grade = document.getElementById("gf-grade").value;
  const semester = document.getElementById("gf-semester").value.trim() || getCurrentSemester();
  if (!courseName || !credits || credits <= 0) return;

  await setDoc(userDoc("gpaEntries", crypto.randomUUID()), {
    courseName,
    credits,
    grade,
    semester,
    createdAt: Date.now(),
  });

  document.getElementById("gpaForm").hidden = true;
  document.getElementById("gf-course").value = "";
  document.getElementById("gf-credits").value = "";
  document.getElementById("gf-grade").value = "A";
  document.getElementById("gf-semester").value = "";
});

/* ---------------- Calendar page (Firestore) ---------------- */
let calCustomEvents = [];
let googleCalEvents = [];
let googleCalAccessToken = null;
let googleCalConnected = false;

const GCAL_BANNER_DEFAULT = "📅 Connect Google Calendar to see your real events here";
const GCAL_SCOPE_ERROR_MSG =
  "Calendar permission missing. Click Connect Google Calendar below, complete the Google popup, and check " +
  '"See and download any calendar you can access using your Google Calendar." ' +
  "If you don't see that checkbox, remove Wisc Dashboard at myaccount.google.com/permissions and try again.";
const gcalBanner = document.getElementById("gcalBanner");
const gcalBannerText = gcalBanner?.querySelector(".gcal-banner__text");
const gcalConnectBtn = document.getElementById("gcalConnectBtn");
const gcalStatus = document.getElementById("gcalStatus");
const gcalDisconnectBtn = document.getElementById("gcalDisconnect");
const gcalRefreshBtn = document.getElementById("gcalRefresh");
const calLegend = document.getElementById("calLegend");

const GCAL_REFRESH_MS = 3 * 60 * 1000;
let gcalRefreshTimer = null;

const CAT_COLORS = {
  class: { dot: "#c5050c", bg: "#fff0f0", text: "#9b0000" },
  personal: { dot: "#2a7ab8", bg: "#f0f7ff", text: "#1a4a80" },
  work: { dot: "#2a7a3a", bg: "#f0fff4", text: "#1a5c30" },
  other: { dot: "#7a5500", bg: "#fff8ed", text: "#7a5500" },
  assignment: { dot: "#c5050c", bg: "#fff0f0", text: "#9b0000" },
  assessment: { dot: "#a07000", bg: "#fff8ed", text: "#7a5500" },
  todo: { dot: "#7a3a9a", bg: "#f8f0ff", text: "#4a1a80" },
  google: { dot: "#4285F4", bg: "#f0f4ff", text: "#1a3a7a" },
};
const CAT_LABELS = {
  class: "Class",
  personal: "Personal",
  work: "Work",
  other: "Other",
  assignment: "Assignment",
  assessment: "Assessment",
  todo: "To-Do",
  google: "Google",
};

let calYear = new Date().getFullYear();
let calMonth = new Date().getMonth();
let selectedDate = todayISO();

function updateGcalUI() {
  if (!gcalBanner || !gcalStatus) return;
  gcalBanner.hidden = googleCalConnected;
  gcalStatus.hidden = !googleCalConnected;
  if (googleCalConnected) setGcalSyncStatus("Google Calendar");
  updateCalLegendGoogle();
}

function updateCalLegendGoogle() {
  if (!calLegend) return;
  let legendItem = calLegend.querySelector(".cal-legend-item--google");
  if (googleCalConnected) {
    if (!legendItem) {
      legendItem = document.createElement("span");
      legendItem.className = "cal-legend-item cal-legend-item--google";
      legendItem.innerHTML = '<span class="cal-dot" style="background:#4285F4"></span>Google';
      calLegend.appendChild(legendItem);
    }
  } else if (legendItem) {
    legendItem.remove();
  }
}

function setGcalBannerMessage(msg) {
  if (gcalBannerText) gcalBannerText.textContent = msg;
}

function resetGoogleCalState() {
  googleCalAccessToken = null;
  googleCalConnected = false;
  googleCalEvents = [];
  stopGcalRefreshTimer();
  setGcalBannerMessage(GCAL_BANNER_DEFAULT);
  updateGcalUI();
}

function startGcalRefreshTimer() {
  stopGcalRefreshTimer();
  if (!googleCalConnected) return;
  gcalRefreshTimer = setInterval(() => {
    if (document.getElementById("page-calendar")?.classList.contains("is-active")) {
      refreshGoogleCalEvents();
    }
  }, GCAL_REFRESH_MS);
}

function stopGcalRefreshTimer() {
  if (gcalRefreshTimer) {
    clearInterval(gcalRefreshTimer);
    gcalRefreshTimer = null;
  }
}

async function saveGoogleCalSettings(accessToken) {
  await setDoc(userDoc("settings", "googleCal"), {
    accessToken,
    connected: true,
    connectedAt: Date.now(),
  });
}

async function fetchGoogleCalendarEvents(accessToken, year, month) {
  const timeMin = new Date(year, month, 1).toISOString();
  const timeMax = new Date(year, month + 1, 0, 23, 59, 59).toISOString();
  const url =
    "https://www.googleapis.com/calendar/v3/calendars/primary/events" +
    `?timeMin=${encodeURIComponent(timeMin)}` +
    `&timeMax=${encodeURIComponent(timeMax)}` +
    "&singleEvents=true" +
    "&orderBy=startTime" +
    "&maxResults=100";

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (res.status === 401) {
    console.warn("Google token expired");
    return null;
  }

  if (res.status === 403) {
    const body = await res.text();
    console.error("Google Calendar API forbidden — missing calendar scope?", res.status, body);
    return { error: "scope" };
  }

  if (!res.ok) {
    console.error("Google Calendar API error", res.status, await res.text());
    return [];
  }

  const data = await res.json();
  return (data.items || []).map((event) => ({
    id: event.id,
    title: event.summary || "(No title)",
    date: event.start?.date || event.start?.dateTime?.slice(0, 10),
    time: event.start?.dateTime ? event.start.dateTime.slice(11, 16) : "",
    category: "google",
    source: "google",
  }));
}

async function handleGoogleCal401() {
  googleCalAccessToken = null;
  googleCalConnected = false;
  googleCalEvents = [];
  stopGcalRefreshTimer();
  try {
    await deleteDoc(userDoc("settings", "googleCal"));
  } catch (err) {
    console.warn("Could not clear Google Calendar settings:", err);
  }
  setGcalBannerMessage("Google Calendar disconnected — please reconnect.");
  updateGcalUI();
  renderCalendar();
}

async function handleGoogleCalScopeError() {
  googleCalAccessToken = null;
  googleCalConnected = false;
  googleCalEvents = [];
  stopGcalRefreshTimer();
  try {
    await deleteDoc(userDoc("settings", "googleCal"));
  } catch (err) {
    console.warn("Could not clear Google Calendar settings:", err);
  }
  setGcalBannerMessage(GCAL_SCOPE_ERROR_MSG);
  updateGcalUI();
  renderCalendar();
}

function setGcalSyncStatus(message) {
  const label = document.querySelector(".gcal-status__label");
  if (label) label.textContent = message;
}

async function applyGoogleCalFetchResult(events) {
  if (events === null) {
    await handleGoogleCal401();
    return false;
  }
  if (events?.error === "scope") {
    await handleGoogleCalScopeError();
    return false;
  }
  googleCalEvents = events;
  console.log(`Google Calendar: loaded ${events.length} event(s) for ${calYear}-${calMonth + 1}`);
  setGcalSyncStatus(`Google Calendar (${events.length})`);
  renderCalendar();
  return true;
}

async function refreshGoogleCalEvents() {
  if (!googleCalConnected || !googleCalAccessToken || !activeUid) return false;
  const events = await fetchGoogleCalendarEvents(
    googleCalAccessToken,
    calYear,
    calMonth
  );
  return await applyGoogleCalFetchResult(events);
}

async function manualRefreshGoogleCal() {
  if (!googleCalConnected || !googleCalAccessToken) return;
  if (gcalRefreshBtn) gcalRefreshBtn.disabled = true;
  try {
    await refreshGoogleCalEvents();
  } finally {
    if (gcalRefreshBtn) gcalRefreshBtn.disabled = false;
  }
}

async function loadGoogleGIS() {
  if (window.google?.accounts?.oauth2) return;

  if (!document.querySelector('script[src="https://accounts.google.com/gsi/client"]')) {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    document.head.appendChild(script);
  }

  const deadline = Date.now() + 15000;
  while (!window.google?.accounts?.oauth2) {
    if (Date.now() > deadline) {
      throw new Error("Google Identity Services not available");
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

function userSignedInWithGoogle() {
  return auth.currentUser?.providerData?.some((p) => p.providerId === "google.com") ?? false;
}

function gcalConnectErrorMessage(err) {
  const msg = err?.message || "";
  if (msg === "access_denied") return GCAL_SCOPE_ERROR_MSG;
  if (
    msg === "bad_request" ||
    msg === "gis_error" ||
    msg === "popup_failed_to_open" ||
    msg === "popup_blocked"
  ) {
    return gcalOAuthConfigErrorMessage();
  }
  if (msg.includes("Identity Services")) {
    return "Google sign-in library failed to load — refresh the page and try again.";
  }
  if (err?.code?.startsWith("auth/")) return authErrorMessage(err);
  if (msg) return `Could not connect — ${msg.replace(/_/g, " ")}.`;
  return "Could not connect — try again.";
}

function gcalOAuthConfigErrorMessage() {
  return (
    "Google Calendar setup is incomplete. In Google Cloud Console → Credentials → " +
    "your Web client, add these Authorized JavaScript origins: " +
    "https://dashboard-3b11e.web.app and https://dashboard-3b11e.firebaseapp.com"
  );
}

async function revokeGoogleAccessToken(accessToken) {
  if (!accessToken) return;
  try {
    await loadGoogleGIS();
    if (!window.google?.accounts?.oauth2?.revoke) return;
    await new Promise((resolve) => {
      window.google.accounts.oauth2.revoke(accessToken, () => resolve());
    });
  } catch (err) {
    console.warn("Could not revoke Google access token:", err);
  }
}

async function tokenGrantsCalendarAccess(accessToken) {
  try {
    if (await verifyCalendarAccessToken(accessToken)) return true;
  } catch (err) {
    console.warn("Calendar API verify error:", err);
  }
  const scopes = await logTokenScopes(accessToken);
  return typeof scopes === "string" && scopes.includes("calendar");
}

async function requestCalendarTokenViaFirebasePopup() {
  if (!auth.currentUser) throw new Error("Not signed in");

  const provider = createGoogleCalendarProvider();
  const result = await reauthenticateWithPopup(auth.currentUser, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken;
  if (!accessToken) throw new Error("No access token from Firebase");
  return accessToken;
}

function requestCalendarAccessTokenViaGIS() {
  return new Promise((resolve, reject) => {
    try {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_WEB_CLIENT_ID,
        scope: "https://www.googleapis.com/auth/calendar.readonly",
        error_callback: (err) => {
          console.error("GIS error_callback", err);
          reject(new Error(err?.type || "gis_error"));
        },
        callback: (response) => {
          if (response.error) {
            console.error("GIS token error", response);
            reject(new Error(response.error));
            return;
          }
          const scope = "https://www.googleapis.com/auth/calendar.readonly";
          if (
            window.google.accounts.oauth2.hasGrantedAllScopes &&
            !window.google.accounts.oauth2.hasGrantedAllScopes(response, scope)
          ) {
            reject(new Error("access_denied"));
            return;
          }
          console.log("GIS calendar token received, length:", response.access_token?.length);
          resolve(response.access_token);
        },
      });
      client.requestAccessToken({ prompt: "consent" });
    } catch (err) {
      reject(err);
    }
  });
}

async function requestGoogleCalendarAccessToken() {
  await loadGoogleGIS();
  try {
    return await requestCalendarAccessTokenViaGIS();
  } catch (gisErr) {
    if (gisErr?.message === "popup_closed_by_user") throw gisErr;
    console.warn("GIS calendar token failed:", gisErr);
    if (!userSignedInWithGoogle()) throw gisErr;
    console.log("Trying Firebase popup fallback for Google account user");
    return requestCalendarTokenViaFirebasePopup();
  }
}

async function verifyCalendarAccessToken(accessToken) {
  const res = await fetch(
    "https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1",
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (res.status === 403 || res.status === 401) {
    console.warn("Calendar access verify failed", res.status, await res.text());
    return false;
  }
  return res.ok;
}

async function logTokenScopes(accessToken) {
  try {
    const res = await fetch(
      `https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
    );
    const data = await res.json();
    console.log("Google token scopes:", data.scope || data);
    return data.scope || "";
  } catch (err) {
    console.warn("Could not inspect token scopes", err);
    return "";
  }
}

async function connectGoogleCalendar() {
  if (!activeUid) return;

  const defaultBtnText = gcalConnectBtn?.textContent || "Connect Google Calendar";
  const previousToken = googleCalAccessToken;
  try {
    if (gcalConnectBtn) {
      gcalConnectBtn.disabled = true;
      gcalConnectBtn.textContent = "Connecting…";
    }

    googleCalAccessToken = null;
    googleCalConnected = false;
    try {
      await deleteDoc(userDoc("settings", "googleCal"));
    } catch (err) {
      console.warn("Could not clear previous Google Calendar settings:", err);
    }
    await revokeGoogleAccessToken(previousToken);

    console.log("Requesting Google Calendar access via GIS for:", auth.currentUser?.email);
    const accessToken = await requestGoogleCalendarAccessToken();
    await logTokenScopes(accessToken);

    const hasAccess = await tokenGrantsCalendarAccess(accessToken);
    if (!hasAccess) {
      await revokeGoogleAccessToken(accessToken);
      setGcalBannerMessage(GCAL_SCOPE_ERROR_MSG);
      gcalBanner.hidden = false;
      updateGcalUI();
      return;
    }

    googleCalAccessToken = accessToken;
    googleCalConnected = true;
    await saveGoogleCalSettings(accessToken);
    console.log("Token saved to Firestore");
    setGcalBannerMessage(GCAL_BANNER_DEFAULT);
    updateGcalUI();

    const ok = await refreshGoogleCalEvents();
    if (!ok) {
      console.warn("GIS connect succeeded but calendar fetch failed");
    }

    if (document.getElementById("page-calendar")?.classList.contains("is-active")) {
      startGcalRefreshTimer();
    }
  } catch (err) {
    if (err?.code === "auth/popup-closed-by-user" || err?.message === "popup_closed_by_user") return;
    console.error("Google Calendar connect failed", err);
    setGcalBannerMessage(gcalConnectErrorMessage(err));
    gcalBanner.hidden = false;
  } finally {
    if (gcalConnectBtn) {
      gcalConnectBtn.disabled = false;
      gcalConnectBtn.textContent = defaultBtnText;
    }
  }
}

async function loadGoogleCalSettings() {
  resetGoogleCalState();
  if (!activeUid) return;

  try {
    const snap = await getDoc(userDoc("settings", "googleCal"));
    const data = snap.data();
    if (data?.connected && data?.accessToken) {
      googleCalAccessToken = data.accessToken;
      googleCalConnected = true;
      updateGcalUI();
      await refreshGoogleCalEvents();
      if (document.getElementById("page-calendar")?.classList.contains("is-active")) {
        startGcalRefreshTimer();
      }
    } else {
      gcalBanner.hidden = false;
    }
  } catch (err) {
    console.warn("Failed to load Google Calendar settings:", err);
    gcalBanner.hidden = false;
  }
}

async function disconnectGoogleCalendar() {
  if (!activeUid) return;
  try {
    await deleteDoc(userDoc("settings", "googleCal"));
  } catch (err) {
    console.warn("Google Calendar disconnect failed:", err);
  }
  resetGoogleCalState();
  gcalBanner.hidden = false;
  renderCalendar();
}

function dateToISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatEventTime(time) {
  if (!time) return "All day";
  const [h, m] = time.split(":");
  const hour = parseInt(h, 10);
  const ampm = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 || 12;
  return `${h12}:${m} ${ampm}`;
}

function getDayDotEvents(iso) {
  const dots = [];

  calCustomEvents
    .filter((e) => e.date === iso)
    .forEach((e) => {
      dots.push({ category: e.category, color: CAT_COLORS[e.category]?.dot || "#8a7e75" });
    });

  assignments
    .filter((a) => a.deadline === iso && a.status !== "done")
    .forEach(() => {
      dots.push({ category: "assignment", color: CAT_COLORS.assignment.dot });
    });

  assessments
    .filter((a) => a.date === iso)
    .forEach(() => {
      dots.push({ category: "assessment", color: CAT_COLORS.assessment.dot });
    });

  tasks
    .filter((t) => t.dueDate === iso && !t.completed)
    .forEach(() => {
      dots.push({ category: "todo", color: CAT_COLORS.todo.dot });
    });

  googleCalEvents
    .filter((e) => e.date === iso)
    .forEach(() => {
      dots.push({ category: "google", color: CAT_COLORS.google.dot });
    });

  return dots;
}

function getDayDetailEvents(iso) {
  const items = [];

  calCustomEvents
    .filter((e) => e.date === iso)
    .forEach((e) => {
      items.push({
        id: e.id,
        title: e.title,
        time: e.time || "",
        category: e.category,
        source: "custom",
        isAllDay: !e.time,
        sortTime: e.time || "",
      });
    });

  assignments
    .filter((a) => a.deadline === iso)
    .forEach((a) => {
      items.push({
        id: `assign-${a.id}`,
        title: a.name,
        time: "",
        category: "assignment",
        source: "assignment",
        isAllDay: true,
        sortTime: "",
      });
    });

  assessments
    .filter((a) => a.date === iso)
    .forEach((a) => {
      items.push({
        id: `assess-${a.id}`,
        title: a.topic,
        time: "",
        category: "assessment",
        source: "assessment",
        isAllDay: true,
        sortTime: "",
      });
    });

  tasks
    .filter((t) => t.dueDate === iso && !t.completed)
    .forEach((t) => {
      items.push({
        id: `todo-${t.id}`,
        title: t.text,
        time: "",
        category: "todo",
        source: "todo",
        isAllDay: true,
        sortTime: "",
      });
    });

  googleCalEvents
    .filter((e) => e.date === iso)
    .forEach((e) => {
      items.push({
        id: `google-${e.id}`,
        title: e.title,
        time: e.time || "",
        category: "google",
        source: "google",
        isAllDay: !e.time,
        sortTime: e.time || "",
      });
    });

  items.sort((a, b) => {
    if (a.isAllDay && !b.isAllDay) return -1;
    if (!a.isAllDay && b.isAllDay) return 1;
    if (!a.isAllDay && !b.isAllDay) return a.sortTime.localeCompare(b.sortTime);
    return a.title.localeCompare(b.title);
  });

  return items;
}

function renderDetail() {
  const events = getDayDetailEvents(selectedDate);
  const title = document.getElementById("calDetailTitle");
  const list = document.getElementById("calEventList");
  const empty = document.getElementById("calDetailEmpty");

  const d = new Date(selectedDate + "T00:00:00");
  title.textContent = d.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

  list.innerHTML = "";
  list.scrollTop = 0;
  events.forEach((ev) => {
    const colors = CAT_COLORS[ev.category] || CAT_COLORS.other;
    const li = document.createElement("li");
    li.className = "cal-event-item";

    const delBtn =
      ev.source === "custom"
        ? `<button type="button" class="cal-event-del row-del" data-id="${ev.id}" aria-label="Delete event">✕</button>`
        : "";

    li.innerHTML = `
      <div class="cal-event-bar" style="background:${colors.bg}; border-left:3px solid ${colors.dot}; color:${colors.text}">
        <div class="cal-event-left">
          <span class="cal-event-time">${formatEventTime(ev.time)}</span>
          <span class="cal-event-title">${ev.title}</span>
        </div>
        <div class="cal-event-right">
          <span class="cal-event-cat cat--${ev.category}" style="background:${colors.bg}; color:${colors.text}">${CAT_LABELS[ev.category]}</span>
          ${delBtn}
        </div>
      </div>
    `;

    const del = li.querySelector(".cal-event-del");
    if (del) {
      del.addEventListener("click", () => {
        if (!confirm("Delete this item?")) return;
        deleteDoc(userDoc("calendarEvents", ev.id));
      });
    }

    list.appendChild(li);
  });

  empty.hidden = events.length > 0;
  list.hidden = events.length === 0;
}

function renderCalendar() {
  const grid = document.getElementById("calGrid");
  const monthYear = document.getElementById("calMonthYear");
  const today = todayISO();

  const firstOfMonth = new Date(calYear, calMonth, 1);
  monthYear.textContent = firstOfMonth.toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });

  const gridStart = new Date(calYear, calMonth, 1 - firstOfMonth.getDay());
  grid.innerHTML = "";

  for (let i = 0; i < 42; i++) {
    const d = new Date(gridStart);
    d.setDate(gridStart.getDate() + i);
    const iso = dateToISO(d);
    const isOtherMonth = d.getMonth() !== calMonth;
    const dayEvents = getDayDotEvents(iso);

    const cell = document.createElement("div");
    cell.className = "calendar__day";
    cell.dataset.date = iso;
    if (iso === today) cell.classList.add("is-today");
    if (iso === selectedDate) cell.classList.add("is-selected");
    if (isOtherMonth) cell.classList.add("is-other-month");

    cell.innerHTML = `<span class="calendar__day-num">${d.getDate()}</span>`;

    if (dayEvents.length) {
      const dots = document.createElement("span");
      dots.className = "calendar__dots";
      const visible = dayEvents.slice(0, 3);
      visible.forEach((ev) => {
        const dot = document.createElement("span");
        dot.className = "cal-dot";
        dot.style.background = ev.color;
        dots.appendChild(dot);
      });
      if (dayEvents.length > 3) {
        const more = document.createElement("span");
        more.className = "cal-dot cal-dot--more";
        more.textContent = `+${dayEvents.length - 3}`;
        dots.appendChild(more);
      }
      cell.appendChild(dots);
    }

    cell.addEventListener("click", () => {
      selectedDate = iso;
      document.getElementById("calEventForm").hidden = true;
      renderCalendar();
    });

    grid.appendChild(cell);
  }

  renderDetail();
}

document.getElementById("calPrev").addEventListener("click", () => {
  calMonth -= 1;
  if (calMonth < 0) {
    calMonth = 11;
    calYear -= 1;
  }
  renderCalendar();
  refreshGoogleCalEvents();
});

document.getElementById("calNext").addEventListener("click", () => {
  calMonth += 1;
  if (calMonth > 11) {
    calMonth = 0;
    calYear += 1;
  }
  renderCalendar();
  refreshGoogleCalEvents();
});

document.getElementById("calToday").addEventListener("click", () => {
  const now = new Date();
  calYear = now.getFullYear();
  calMonth = now.getMonth();
  selectedDate = todayISO();
  document.getElementById("calEventForm").hidden = true;
  renderCalendar();
  refreshGoogleCalEvents();
});

gcalConnectBtn?.addEventListener("click", () => connectGoogleCalendar());
gcalDisconnectBtn?.addEventListener("click", () => disconnectGoogleCalendar());
gcalRefreshBtn?.addEventListener("click", () => manualRefreshGoogleCal());

window.addEventListener("focus", () => {
  if (
    googleCalConnected &&
    document.getElementById("page-calendar")?.classList.contains("is-active")
  ) {
    refreshGoogleCalEvents();
  }
});

document.getElementById("calAddBtn").addEventListener("click", () => {
  document.getElementById("calEventForm").hidden = false;
  document.getElementById("calFormDateLabel").textContent = new Date(
    selectedDate + "T00:00:00"
  ).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  document.getElementById("cef-title").focus();
});

document.getElementById("cef-cancel").addEventListener("click", () => {
  document.getElementById("calEventForm").hidden = true;
  document.getElementById("cef-title").value = "";
  document.getElementById("cef-time").value = "";
  document.getElementById("cef-cat").value = "class";
});

document.getElementById("cef-save").addEventListener("click", async () => {
  const title = document.getElementById("cef-title").value.trim();
  if (!title) return;

  await setDoc(userDoc("calendarEvents", crypto.randomUUID()), {
    title,
    date: selectedDate,
    time: document.getElementById("cef-time").value,
    category: document.getElementById("cef-cat").value,
  });

  document.getElementById("cef-title").value = "";
  document.getElementById("cef-time").value = "";
  document.getElementById("cef-cat").value = "class";
  document.getElementById("calEventForm").hidden = true;
});

/* ---------------- Projects page (Firestore) ---------------- */
const PROJECT_EMOJIS = ["📁", "🎓", "💻", "🔬", "📝", "🚀", "🎨", "📊", "🏗️", "⚡", "🦡", "📚"];
const PROJECT_STATUS_LABEL = {
  active: "Active",
  planning: "Planning",
  "on-hold": "On hold",
  completed: "Completed",
};
const PROJECT_STATUS_CLASS = {
  active: "project-status--active",
  planning: "project-status--planning",
  "on-hold": "project-status--hold",
  completed: "project-status--done",
};
const PROJECT_CAT_LABEL = {
  academic: "Academic",
  personal: "Personal",
  work: "Work",
  other: "Other",
};

let projects = [];
let projectTab = "all";
let editingProjectId = null;
let modalTodos = [];

const projectModalOverlay = document.getElementById("projectModalOverlay");
const projectsGrid = document.getElementById("projectsGrid");
const projectsEmpty = document.getElementById("projectsEmpty");

function filterProjects(list) {
  if (projectTab === "active") {
    return list.filter((p) => p.status !== "completed");
  }
  if (projectTab === "completed") {
    return list.filter((p) => p.status === "completed");
  }
  return list;
}

function projectTodoStats(todos) {
  const items = Array.isArray(todos) ? todos : [];
  const done = items.filter((t) => t.completed).length;
  return { done, total: items.length };
}

function renderProjects() {
  const rows = filterProjects(projects);
  projectsGrid.innerHTML = "";

  rows.forEach((p) => {
    const stats = projectTodoStats(p.todos);
    const card = document.createElement("article");
    card.className = "project-card";
    card.innerHTML = `
      <div class="project-card__emoji">${p.emoji || "📁"}</div>
      <div class="project-card__top">
        <span class="project-card__cat">${PROJECT_CAT_LABEL[p.category] || "Other"}</span>
        <span class="project-card__status ${PROJECT_STATUS_CLASS[p.status] || ""}">${PROJECT_STATUS_LABEL[p.status] || p.status}</span>
      </div>
      <h3 class="project-card__title">${p.title}</h3>
      <p class="project-card__desc">${p.description || ""}</p>
      <div class="project-card__progress-wrap">
        <div class="project-card__progress-bar">
          <div class="project-card__progress-fill" style="width:${p.progress ?? 0}%"></div>
        </div>
        <span class="project-card__progress-pct">${p.progress ?? 0}%</span>
      </div>
      <div class="project-card__todos-summary">
        <span>✓ ${stats.done}/${stats.total} tasks</span>
      </div>
      ${p.url ? `<a class="project-card__link" href="${p.url}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Open link →</a>` : ""}
    `;
    card.addEventListener("click", () => openProjectModal(p.id));
    projectsGrid.appendChild(card);
  });

  const empty = rows.length === 0;
  projectsGrid.hidden = empty;
  projectsEmpty.hidden = !empty;
}

function renderModalTodos() {
  const list = document.getElementById("projectTodosList");
  list.innerHTML = "";
  modalTodos.forEach((todo) => {
    const li = document.createElement("li");
    li.className = `project-todo-item${todo.completed ? " is-done" : ""}`;
    li.innerHTML = `
      <label class="project-todo-check">
        <input type="checkbox"${todo.completed ? " checked" : ""} />
        <span class="project-todo-circle"></span>
      </label>
      <span class="project-todo-text">${todo.text}</span>
      <button type="button" class="project-todo-del" aria-label="Delete task">✕</button>
    `;
    li.querySelector("input").addEventListener("change", (e) => {
      todo.completed = e.target.checked;
      li.classList.toggle("is-done", todo.completed);
    });
    li.querySelector(".project-todo-del").addEventListener("click", () => {
      modalTodos = modalTodos.filter((t) => t.id !== todo.id);
      renderModalTodos();
    });
    list.appendChild(li);
  });
}

function resetProjectForm() {
  editingProjectId = null;
  modalTodos = [];
  document.getElementById("projectModalTitle").textContent = "New Project";
  document.getElementById("projectEmojiBtn").textContent = "📁";
  document.getElementById("pf-title").value = "";
  document.getElementById("pf-desc").value = "";
  document.getElementById("pf-category").value = "personal";
  document.getElementById("pf-status").value = "active";
  document.getElementById("pf-url").value = "";
  document.getElementById("pf-progress").value = "0";
  document.getElementById("pf-progressVal").textContent = "0%";
  document.getElementById("pf-todoInput").value = "";
  document.getElementById("projectDelete").hidden = true;
  document.getElementById("projectEmojiPicker").hidden = true;
  renderModalTodos();
}

function openProjectModal(id) {
  const p = projects.find((x) => x.id === id);
  if (!p) return;
  editingProjectId = id;
  modalTodos = (p.todos || []).map((t) => ({ ...t }));
  document.getElementById("projectModalTitle").textContent = "Edit Project";
  document.getElementById("projectEmojiBtn").textContent = p.emoji || "📁";
  document.getElementById("pf-title").value = p.title || "";
  document.getElementById("pf-desc").value = p.description || "";
  document.getElementById("pf-category").value = p.category || "personal";
  document.getElementById("pf-status").value = p.status || "active";
  document.getElementById("pf-url").value = p.url || "";
  document.getElementById("pf-progress").value = String(p.progress ?? 0);
  document.getElementById("pf-progressVal").textContent = `${p.progress ?? 0}%`;
  document.getElementById("projectDelete").hidden = false;
  renderModalTodos();
  projectModalOverlay.hidden = false;
}

function closeProjectModal() {
  projectModalOverlay.hidden = true;
  resetProjectForm();
}

function buildEmojiPicker() {
  const picker = document.getElementById("projectEmojiPicker");
  picker.innerHTML = PROJECT_EMOJIS.map(
    (e) => `<span role="button" tabindex="0" aria-label="Emoji ${e}">${e}</span>`
  ).join("");
  picker.querySelectorAll("span").forEach((span) => {
    const pick = () => {
      document.getElementById("projectEmojiBtn").textContent = span.textContent;
      picker.hidden = true;
    };
    span.addEventListener("click", pick);
    span.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        pick();
      }
    });
  });
}

document.getElementById("projectAdd").addEventListener("click", () => {
  resetProjectForm();
  projectModalOverlay.hidden = false;
  document.getElementById("pf-title").focus();
});

document.getElementById("projectModalClose").addEventListener("click", closeProjectModal);
document.getElementById("projectCancel").addEventListener("click", closeProjectModal);

projectModalOverlay.addEventListener("click", (e) => {
  if (e.target === projectModalOverlay) closeProjectModal();
});

document.getElementById("projectEmojiBtn").addEventListener("click", () => {
  const picker = document.getElementById("projectEmojiPicker");
  picker.hidden = !picker.hidden;
});

document.getElementById("pf-progress").addEventListener("input", (e) => {
  document.getElementById("pf-progressVal").textContent = `${e.target.value}%`;
});

document.getElementById("pf-todoAdd").addEventListener("click", () => {
  const input = document.getElementById("pf-todoInput");
  const text = input.value.trim();
  if (!text) return;
  modalTodos.push({ id: crypto.randomUUID(), text, completed: false });
  input.value = "";
  renderModalTodos();
});

document.getElementById("pf-todoInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    document.getElementById("pf-todoAdd").click();
  }
});

document.getElementById("projectSave").addEventListener("click", async () => {
  const title = document.getElementById("pf-title").value.trim();
  if (!title) return;

  const data = {
    title,
    description: document.getElementById("pf-desc").value.trim(),
    emoji: document.getElementById("projectEmojiBtn").textContent.trim() || "📁",
    category: document.getElementById("pf-category").value,
    status: document.getElementById("pf-status").value,
    url: document.getElementById("pf-url").value.trim(),
    progress: Number(document.getElementById("pf-progress").value),
    todos: modalTodos,
    createdAt: Date.now(),
  };

  const id = editingProjectId || crypto.randomUUID();
  if (editingProjectId) {
    const existing = projects.find((p) => p.id === editingProjectId);
    if (existing?.createdAt) data.createdAt = existing.createdAt;
    await updateDoc(userDoc("projects", id), data);
  } else {
    await setDoc(userDoc("projects", id), data);
  }
  closeProjectModal();
});

document.getElementById("projectDelete").addEventListener("click", async () => {
  if (!editingProjectId) return;
  if (!confirm("Delete this item?")) return;
  await deleteDoc(userDoc("projects", editingProjectId));
  closeProjectModal();
});

document.querySelectorAll(".projects-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    projectTab = btn.dataset.tab;
    document.querySelectorAll(".projects-tab").forEach((b) => {
      b.classList.toggle("is-active", b === btn);
    });
    renderProjects();
  });
});

buildEmojiPicker();

/* ---------------- Global search ---------------- */
const searchInput = document.getElementById("searchInput");
const searchDropdown = document.getElementById("searchDropdown");

const SEARCH_SOURCES = [
  {
    label: "To-Do",
    color: "#7a3a9a",
    getItems: () => tasks,
    match: (t, q) => t.text.toLowerCase().includes(q),
    render: (t) => ({
      title: t.text,
      meta: t.dueDate ? formatDueDate(t.dueDate) : "",
      action: () => {
        navItems.forEach((i) => i.classList.remove("is-active"));
        document.querySelector('.nav-item[data-page="main"]').classList.add("is-active");
        pageTitle.textContent = "Main";
        showPage("main");
        document.getElementById("todoApp").scrollIntoView({ behavior: "smooth", block: "start" });
      },
    }),
  },
  {
    label: "Assignment",
    color: "#c5050c",
    getItems: () => assignments,
    match: (a, q) =>
      a.name.toLowerCase().includes(q) || (a.course || "").toLowerCase().includes(q),
    render: (a) => ({
      title: a.name,
      meta: a.course || (a.deadline ? formatDueDate(a.deadline) : ""),
      action: () => {
        navItems.forEach((i) => i.classList.remove("is-active"));
        document.querySelector('.nav-item[data-page="main"]').classList.add("is-active");
        pageTitle.textContent = "Main";
        showPage("main");
        document.getElementById("assignmentTracker").scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      },
    }),
  },
  {
    label: "Assessment",
    color: "#a07000",
    getItems: () => assessments,
    match: (a, q) =>
      a.topic.toLowerCase().includes(q) ||
      (a.type || "").toLowerCase().includes(q) ||
      (a.notes || "").toLowerCase().includes(q),
    render: (a) => ({
      title: a.topic,
      meta: a.type || "",
      action: () => {
        navItems.forEach((i) => i.classList.remove("is-active"));
        document.querySelector('.nav-item[data-page="main"]').classList.add("is-active");
        pageTitle.textContent = "Main";
        showPage("main");
        document.getElementById("assessmentTracker").scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      },
    }),
  },
  {
    label: "Course",
    color: "#1a4a80",
    getItems: () => courses,
    match: (c, q) =>
      c.name.toLowerCase().includes(q) ||
      (c.code || "").toLowerCase().includes(q) ||
      (c.prof || "").toLowerCase().includes(q),
    render: (c) => ({
      title: c.name,
      meta: [c.code, c.prof].filter(Boolean).join(" · "),
      action: () => {
        navItems.forEach((i) => i.classList.remove("is-active"));
        document.querySelector('.nav-item[data-page="main"]').classList.add("is-active");
        pageTitle.textContent = "Main";
        showPage("main");
        document.getElementById("coursesSection").scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      },
    }),
  },
  {
    label: "Project",
    color: "#2a7a3a",
    getItems: () => projects,
    match: (p, q) =>
      p.title.toLowerCase().includes(q) ||
      (p.description || "").toLowerCase().includes(q) ||
      (p.category || "").toLowerCase().includes(q) ||
      (p.todos || []).some((t) => t.text.toLowerCase().includes(q)),
    render: (p) => ({
      title: p.title,
      meta: p.category || "",
      action: () => {
        navItems.forEach((i) => i.classList.remove("is-active"));
        document.querySelector('.nav-item[data-page="projects"]').classList.add("is-active");
        pageTitle.textContent = "Projects";
        showPage("projects");
        setTimeout(() => openProjectModal(p.id), 150);
      },
    }),
  },
  {
    label: "Quick Link",
    color: "#c5050c",
    getItems: () => quickLinks,
    match: (l, q) => l.label.toLowerCase().includes(q) || l.url.toLowerCase().includes(q),
    render: (l) => ({
      title: l.label,
      meta: l.url,
      action: () => window.open(l.url, "_blank", "noopener"),
    }),
  },
  {
    label: "Event",
    color: "#2a7ab8",
    getItems: () => calCustomEvents,
    match: (e, q) =>
      e.title.toLowerCase().includes(q) || (e.category || "").toLowerCase().includes(q),
    render: (e) => ({
      title: e.title,
      meta: e.date ? formatDueDate(e.date) : "",
      action: () => {
        navItems.forEach((i) => i.classList.remove("is-active"));
        document.querySelector('.nav-item[data-page="calendar"]').classList.add("is-active");
        pageTitle.textContent = "Calendar";
        selectedDate = e.date;
        showPage("calendar");
      },
    }),
  },
];

function runSearch(raw) {
  const q = raw.trim().toLowerCase();
  searchDropdown.innerHTML = "";

  if (!q) {
    searchDropdown.hidden = true;
    return;
  }

  const results = [];
  SEARCH_SOURCES.forEach((source) => {
    source.getItems().forEach((item) => {
      if (source.match(item, q)) {
        const rendered = source.render(item);
        results.push({ ...rendered, label: source.label, color: source.color });
      }
    });
  });

  if (results.length === 0) {
    searchDropdown.innerHTML = `<div class="search-empty">No results for "<strong>${raw}</strong>"</div>`;
    searchDropdown.hidden = false;
    return;
  }

  results.slice(0, 8).forEach((r, i) => {
    const item = document.createElement("div");
    item.className = "search-result";
    item.setAttribute("tabindex", "0");
    item.innerHTML = `
      <span class="search-result__badge" style="background:${r.color}20;color:${r.color}">
        ${r.label}
      </span>
      <span class="search-result__title">${r.title}</span>
      ${r.meta ? `<span class="search-result__meta">${r.meta}</span>` : ""}
    `;
    item.addEventListener("mousedown", (e) => {
      e.preventDefault();
      closeSearch();
      r.action();
    });
    item.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        closeSearch();
        r.action();
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = searchDropdown.children[i + 1];
        if (next) next.focus();
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (i === 0) searchInput.focus();
        else searchDropdown.children[i - 1]?.focus();
      }
      if (e.key === "Escape") closeSearch();
    });
    searchDropdown.appendChild(item);
  });

  if (results.length > 8) {
    const more = document.createElement("div");
    more.className = "search-more";
    more.textContent = `+${results.length - 8} more results`;
    searchDropdown.appendChild(more);
  }

  searchDropdown.hidden = false;
}

function closeSearch() {
  searchDropdown.hidden = true;
  searchInput.value = "";
}

searchInput.addEventListener("input", (e) => runSearch(e.target.value));

searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSearch();
  if (e.key === "ArrowDown") {
    e.preventDefault();
    searchDropdown.children[0]?.focus();
  }
});

document.addEventListener("click", (e) => {
  if (!document.getElementById("searchWrap").contains(e.target)) {
    searchDropdown.hidden = true;
  }
});

async function bootstrapDashboard() {
  await migrateLocalStorageToFirestore();
  await removePlaceholderTodos();
  resetDraft();
}

function updateUserUI(user) {
  const name = user.displayName || user.email.split("@")[0];
  document.getElementById("userName").textContent = name;
  document.getElementById("userAvatar").textContent = name.charAt(0).toUpperCase();
  document.getElementById("coverWelcome").textContent = `Welcome back, ${name}`;
}

function clearDashboardState() {
  tasks = [];
  quickLinks = [];
  assignments = [];
  assessments = [];
  courses = [];
  gpaEntries = [];
  calCustomEvents = [];
  projects = [];
  resetGoogleCalState();
  render();
  renderQuickLinks();
  renderAssignments();
  renderAssessments();
  renderCourses();
  renderGpa();
  renderProjects();
}

function teardownDashboard() {
  firestoreUnsubs.forEach((unsub) => unsub());
  firestoreUnsubs.length = 0;
  activeUid = null;
  hideClockEditForm();
  applyHomeClock(HOME_CLOCK_DEFAULTS);
  clearDashboardState();
}

function startFirestoreListeners() {
  const todosQuery = query(userRoot("todos"), orderBy("createdAt", "asc"));
  addFirestoreUnsub(
    onSnapshot(todosQuery, (snapshot) => {
      tasks = docsToArray(snapshot);
      render();
      if (document.getElementById("page-calendar")?.classList.contains("is-active")) {
        renderCalendar();
      }
    })
  );

  addFirestoreUnsub(
    onSnapshot(userDoc("settings", "cover"), (snap) => {
      const dataUrl = snap.data()?.dataUrl;
      const src =
        dataUrl && dataUrl !== LEGACY_DEFAULT_COVER ? dataUrl : DEFAULT_COVER;
      setCover(src);
    })
  );

  addFirestoreUnsub(
    onSnapshot(userDoc("settings", "homeClock"), (snap) => {
      applyHomeClock(snap.exists() ? snap.data() : HOME_CLOCK_DEFAULTS);
    })
  );

  const quickLinksQuery = query(userRoot("quickLinks"), orderBy("createdAt", "asc"));
  addFirestoreUnsub(
    onSnapshot(quickLinksQuery, (snapshot) => {
      quickLinks = docsToArray(snapshot);
      renderQuickLinks();
    })
  );

  addFirestoreUnsub(
    onSnapshot(userRoot("assignments"), (snapshot) => {
      assignments = docsToArray(snapshot);
      renderAssignments();
      if (document.getElementById("page-calendar")?.classList.contains("is-active")) {
        renderCalendar();
      }
    })
  );

  addFirestoreUnsub(
    onSnapshot(userRoot("assessments"), (snapshot) => {
      assessments = docsToArray(snapshot);
      renderAssessments();
      if (document.getElementById("page-calendar")?.classList.contains("is-active")) {
        renderCalendar();
      }
    })
  );

  addFirestoreUnsub(
    onSnapshot(userRoot("courses"), (snapshot) => {
      courses = docsToArray(snapshot);
      renderCourses();
      updateGpaCourseDatalist();
    })
  );

  addFirestoreUnsub(
    onSnapshot(userRoot("gpaEntries"), (snapshot) => {
      gpaEntries = docsToArray(snapshot);
      renderGpa();
    })
  );

  addFirestoreUnsub(
    onSnapshot(userRoot("calendarEvents"), (snapshot) => {
      calCustomEvents = docsToArray(snapshot);
      if (document.getElementById("page-calendar")?.classList.contains("is-active")) {
        renderCalendar();
      }
    })
  );

  addFirestoreUnsub(
    onSnapshot(userRoot("projects"), (snapshot) => {
      projects = docsToArray(snapshot).sort(
        (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
      );
      renderProjects();
    })
  );
}

async function initDashboard(user) {
  teardownDashboard();
  activeUid = user.uid;
  updateUserUI(user);
  await loadHomeClockSettings();
  await loadGoogleCalSettings();
  await bootstrapDashboard();
  startFirestoreListeners();
}

/* ---------------- Auth ---------------- */
const AUTH_ERRORS = {
  "auth/invalid-email": "Invalid email address.",
  "auth/user-disabled": "This account has been disabled.",
  "auth/user-not-found": "No account found with this email.",
  "auth/wrong-password": "Incorrect password.",
  "auth/invalid-credential": "Incorrect email or password.",
  "auth/email-already-in-use": "An account already exists with this email.",
  "auth/weak-password": "Password must be at least 6 characters.",
  "auth/too-many-requests": "Too many attempts. Try again later.",
  "auth/account-exists-with-different-credential":
    "An account already exists with this email. Sign in with email/password first.",
  "auth/popup-blocked": "Popup blocked. Allow popups for this site and try again.",
  "auth/cancelled-popup-request": "Please wait for the sign-in popup to finish.",
};

const authOverlay = document.getElementById("authOverlay");
const appRoot = document.getElementById("appRoot");
const authPanelLogin = document.getElementById("authPanelLogin");
const authPanelSignup = document.getElementById("authPanelSignup");
const authTabLogin = document.getElementById("authTabLogin");
const authTabSignup = document.getElementById("authTabSignup");
const authLoginError = document.getElementById("authLoginError");
const authSignupError = document.getElementById("authSignupError");
const authLoginMessage = document.getElementById("authLoginMessage");
const authGoogleBtn = document.getElementById("authGoogleBtn");
const authGoogleBtnLabel = document.getElementById("authGoogleBtnLabel");
const authGoogleError = document.getElementById("authGoogleError");

function authErrorMessage(err) {
  return AUTH_ERRORS[err?.code] || err?.message || "Something went wrong. Please try again.";
}

function showAuthPanel(panel) {
  const login = panel === "login";
  authTabLogin.classList.toggle("is-active", login);
  authTabSignup.classList.toggle("is-active", !login);
  authPanelLogin.hidden = !login;
  authPanelSignup.hidden = login;
  authLoginError.hidden = true;
  authSignupError.hidden = true;
  authLoginMessage.hidden = true;
  if (authGoogleError) authGoogleError.hidden = true;
}

function showAuthOverlay(panel = "login") {
  authOverlay.hidden = false;
  appRoot.hidden = true;
  showAuthPanel(panel);
}

function hideAuthOverlay() {
  authOverlay.hidden = true;
  appRoot.hidden = false;
}

authTabLogin.addEventListener("click", () => showAuthPanel("login"));
authTabSignup.addEventListener("click", () => showAuthPanel("signup"));

async function signInWithGoogleFromAuth() {
  if (!authGoogleBtn) return;
  if (authGoogleError) authGoogleError.hidden = true;
  try {
    authGoogleBtn.disabled = true;
    if (authGoogleBtnLabel) authGoogleBtnLabel.textContent = "Connecting…";
    const provider = new GoogleAuthProvider();
    await signInWithPopup(auth, provider);
  } catch (err) {
    if (err?.code === "auth/popup-closed-by-user") return;
    console.error("Auth Google sign-in failed", err);
    if (authGoogleError) {
      authGoogleError.textContent = authErrorMessage(err);
      authGoogleError.hidden = false;
    }
  } finally {
    authGoogleBtn.disabled = false;
    if (authGoogleBtnLabel) authGoogleBtnLabel.textContent = "Continue with Google";
  }
}

authGoogleBtn?.addEventListener("click", () => signInWithGoogleFromAuth());

document.getElementById("authLoginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  authLoginError.hidden = true;
  authLoginMessage.hidden = true;
  const email = document.getElementById("authLoginEmail").value.trim();
  const password = document.getElementById("authLoginPassword").value;
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    authLoginError.textContent = authErrorMessage(err);
    authLoginError.hidden = false;
  }
});

document.getElementById("authSignupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  authSignupError.hidden = true;
  const email = document.getElementById("authSignupEmail").value.trim();
  const password = document.getElementById("authSignupPassword").value;
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    const displayName = email.split("@")[0];
    await updateProfile(cred.user, { displayName });
  } catch (err) {
    authSignupError.textContent = authErrorMessage(err);
    authSignupError.hidden = false;
  }
});

document.getElementById("authForgotBtn").addEventListener("click", async () => {
  authLoginError.hidden = true;
  authLoginMessage.hidden = true;
  const email = document.getElementById("authLoginEmail").value.trim();
  if (!email) {
    authLoginError.textContent = "Enter your email address first.";
    authLoginError.hidden = false;
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    authLoginMessage.textContent = "Password reset email sent. Check your inbox.";
    authLoginMessage.hidden = false;
  } catch (err) {
    authLoginError.textContent = authErrorMessage(err);
    authLoginError.hidden = false;
  }
});

document.getElementById("authSignOut").addEventListener("click", async () => {
  await signOut(auth);
  window.location.href = "/";
});

onAuthStateChanged(auth, async (user) => {
  if (user) {
    hideAuthOverlay();
    await initDashboard(user);
    if (!window.location.pathname.startsWith("/app")) {
      window.location.replace("/app");
    }
  } else {
    teardownDashboard();
    if (window.location.pathname.startsWith("/app")) {
      showAuthOverlay("login");
    } else {
      window.location.replace("/");
    }
  }
});
