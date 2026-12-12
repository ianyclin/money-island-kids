// 小小理財島 PWA：路由、開機、每月獎勵、自動行情、Service Worker、安裝提示。
// SW 註冊、shell-updated 提示、visualViewport 鍵盤頂高、storage.persist 照 ../stamps/index.html
// 4006–4039、4088–4097 行搬過來，註解保留。

import * as db from "./db.js";
import * as store from "./store.js";
import * as pin from "./pin.js";
import { derive } from "./state.js";
import * as gist from "./gist.js";
import * as cloud from "./cloud.js";
import * as backup from "./backup.js";
import * as setup from "./ui/setup.js";
import * as backupStatus from "./backup-status.js";
import { stateGate, showStatus, closeModal, confirmDialog, isModalOpen, syncModalBackdrop, timestampText, applyListHolds, applyCloudHold, setCloudLedgerProvider, setChildDeviceProvider, backupStatusText, backupHealthFailed, syncTopBar, syncKidSwitcher } from "./ui/common.js";
import * as cloudCard from "./ui/cloud-card.js";
import { html, raw, entryScrollPlan, ENTRY_SCROLL_KEY } from "./util.js";
import { BUILD } from "./build.js";

// ---------- 路由表 ----------
// hash 路由：GitHub Pages 沒有伺服器可以改寫網址，所有頁面共用同一份 index.html。
// 路由表照 v2 規格第 2 節：#/growth、#/more 新增；#/dreams 保留為 #/growth 的別名（舊連結不斷）。
const ROUTES = {
  "#/": { id: "home", load: () => import("./ui/home.js") },
  "#/growth": { id: "growth", load: () => import("./ui/growth.js") },
  "#/history": { id: "history", load: () => import("./ui/history.js") },
  "#/more": { id: "more", load: () => import("./ui/more.js") },
  "#/parent": { id: "parent", load: () => import("./ui/parent.js") },
  "#/parent/investments": { id: "parent-investments", load: () => import("./ui/parent-investments.js") },
  "#/setup": { id: "setup", module: setup },
};
ROUTES["#/dreams"] = ROUTES["#/growth"];

// 孩子裝置（雲端記帳的孩子共用平板）打家長區網址時，換成 cloud-card.js 的說明頁（入口都不顯示，這頁只給直接打網址的）
const PARENT_ROUTES = new Set(["#/parent", "#/parent/investments"]);
const CHILD_PARENT_PAGE = cloudCard.childParentPage;

function currentHash() {
  const hash = location.hash || "#/";
  const base = hash.split("?")[0];
  return ROUTES[base] ? base : "#/";
}

function root() { return document.getElementById("app"); }

// ---------- 目前的狀態與選中的孩子 ----------
function readState() {
  try { return store.getState(); } catch (e) { return null; }
}

const PROFILE_STORAGE_KEY = "money-island-profile";   // 照 app/money-state-cache.tsx

function storedProfileId(state) {
  let stored = "";
  try { stored = localStorage.getItem(PROFILE_STORAGE_KEY) || ""; } catch (e) {}
  return stored || (state.meta && state.meta.selectedProfileId) || "";
}

function selectedProfile(profiles, state) {
  const wanted = storedProfileId(state);
  return profiles.find((item) => item.id === wanted) || profiles[0] || null;
}

// 切換小朋友只是畫面狀態：寫 localStorage（照原本）與 state.meta，不走 commit——
// 不然每切一次都會存檔、排快照、排 Gist 同步，頂端還會寫「剛剛已儲存」。
export function chooseProfile(id) {
  const state = readState();
  if (!state || !(state.profiles || []).some((item) => item.id === id)) return;
  // 已經是選中的那一個就什麼都不做：v2 的殼每一頁都有孩子切換（側欄＋頁首），
  // 加上舊頁面自己也還接著 data-choose-profile，同一次點擊可能被處理兩次——
  // 第二次一定是「切到已經選中的人」，在這裡擋掉就不會多重繪一輪。
  if (storedProfileId(state) === id) return;
  if (!state.meta) state.meta = {};
  state.meta.selectedProfileId = id;
  // 雲端記帳批 3（design.md 2.5）：雲端模式下也記進這台的裝置欄位，下一次推送疊回去，不會被改掉
  if (cloud.isOn()) { try { cloud.setDeviceField("selectedProfileId", id); } catch (e) {} }
  try { localStorage.setItem(PROFILE_STORAGE_KEY, id); } catch (e) {}
  void render();
}

// 孩子切換的統一委派（規格 3.3）：appShell() 的側欄與頁首 chip 都帶 data-choose-profile，
// 不屬於任何一個頁面模組，所以接在 document 上。舊頁面自己綁的那一份先留著，
// chooseProfile() 上面的「已經選中就不做事」保證不會重覆重繪。
document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest("[data-choose-profile]");
  if (!button) return;
  chooseProfile(button.getAttribute("data-choose-profile"));
});

// v32：頂端色塊右邊的「目前的孩子」（common.topBarKid）：點一下捲回頁面頂端，姓名切換列在那裡
// v33：這一頁沒有姓名列（data-top-kid="home"：更多、家長區、投資頁）就改成前往首頁（換頁本來就回頂端）
document.addEventListener("click", (event) => {
  const target = event.target;
  const kid = target instanceof Element ? target.closest("[data-top-kid]") : null;
  if (!kid) return;
  if (kid.getAttribute("data-top-kid") === "home") { navigate("#/"); return; }
  window.scrollTo(0, 0);
});

export function navigate(hash) {
  if (location.hash === hash) { void render(); return; }
  location.hash = hash;
}

// ---------- 整頁重繪 ----------
// 重繪的時機只有兩種：路由切換、store 提交後（store.subscribe → refresh）。
let rendering = false;
let pendingRender = false;
let lastRenderedRoute = "";   // 批 5：上一次畫出來的路由，用來分辨「換頁」與「同一頁重繪」
const loadedRoutes = new Set();   // v18：這個分頁已經載入過的延遲載入頁面模組（路由 id）

// v18（驗收 45bce23）：頁面模組最多等 15 秒。網路不穩時 import() 可能一直不回來，畫面就永遠停在上一頁或骨架；
// 逾時走既有的「這一頁載不進來＋再試一次」。模組之後才到也不會再畫一次：這一次 render 已經放棄它了，
// 按「再試一次」時 import() 會拿到同一個（已經到了的）模組。
const ROUTE_LOAD_TIMEOUT_MS = 15000;
const ROUTE_LOAD_TIMEOUT_TEXT = "等了 15 秒還沒載完，可能是網路不穩";
function withTimeout(promise, ms, message) {
  let timer = 0;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------- 疑問-1：上一頁／下一頁回到離開時的捲動位置 ----------
// 分辨「上一頁／下一頁」與「點連結進新頁」的方法：每一筆畫過的瀏覽紀錄都在 history.state 蓋一個記號；
// 點連結、分頁列或程式改 location.hash 都會產生一筆沒有記號的新紀錄，回到有記號的紀錄就是上一頁／下一頁。
// 瀏覽器自己的捲動還原關掉，免得兩邊打架。
// 驗收 C3：捲動位置改記在每一筆瀏覽紀錄自己的 history.state 上（以前依頁面記，同一頁的兩筆紀錄會共用一個位置）。
// 捲動停下來 120ms 後寫一次；點擊（捕捉階段，在連結換網址之前）也先寫一次，免得剛捲完馬上點連結時沒記到。
const ENTRY_MARK = "moneyIslandEntry";
const ENTRY_SCROLL = ENTRY_SCROLL_KEY;
let scrollSaveTimer = 0;
let scrollTracking = false;    // 這一筆紀錄畫好、捲動位置定下來之後才開始記（換頁途中的捲動不算）
try { if ("scrollRestoration" in history) history.scrollRestoration = "manual"; } catch (e) {}

function currentEntryState() {
  try { return history.state && typeof history.state === "object" ? history.state : {}; } catch (e) { return {}; }
}

function saveEntryScroll() {
  clearTimeout(scrollSaveTimer);
  if (!scrollTracking || !entryVisited()) return;
  const current = currentEntryState();
  const y = Math.round(window.scrollY);
  if (current[ENTRY_SCROLL] === y) return;
  try { history.replaceState({ ...current, [ENTRY_SCROLL]: y }, ""); } catch (e) {}
}
window.addEventListener("scroll", () => {
  clearTimeout(scrollSaveTimer);
  scrollSaveTimer = setTimeout(saveEntryScroll, 120);
}, { passive: true });
document.addEventListener("click", saveEntryScroll, true);
window.addEventListener("pagehide", saveEntryScroll);

function entryVisited() {
  try { return Boolean(history.state && history.state[ENTRY_MARK]); } catch (e) { return false; }
}

function markEntry() {
  if (entryVisited()) return;
  try { history.replaceState({ ...currentEntryState(), [ENTRY_MARK]: true }, ""); } catch (e) {}
}

// 上一頁／下一頁回到這一筆紀錄離開時的位置；點連結、分頁列進新頁一律回頂端（v14：算法搬到 util.entryScrollPlan）
export function scrollTargetFor(entryState, traversal) {
  return entryScrollPlan(entryState, traversal).top;
}

// 路由（# 後、? 前；#/dreams 是 #/growth 的別名）
function routeOf(hash) {
  const base = String(hash || "#/").split("?")[0] || "#/";
  const route = ROUTES[base];
  return route ? route.id : base;
}

// 批 5：點目前所在的分頁（分頁列、側欄、左上角品牌）不會觸發 hashchange，自己捲回頂端。
// 驗收 C3：比路由、不比完整網址（#/growth?… 時點「成長」也算同一頁）。
document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const link = target.closest(".tabbar a[href], .sidenav a[href], .sidebar .brand[href]");
  if (!link || event.defaultPrevented) return;
  const href = link.getAttribute("href") || "";
  if (routeOf(href) !== routeOf(location.hash || "#/")) return;
  event.preventDefault();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

export async function refresh() { await render(); }

async function render() {
  if (rendering) { pendingRender = true; return; }
  rendering = true;
  try {
    const mount = root();
    if (!mount) return;
    const hash = currentHash();
    const state = readState();
    const recovering = (!state || !Array.isArray(state.profiles)) && db.hasState() && hash !== "#/setup";

    // 批 5：換了路由（上一頁、分頁列、彈窗裡的連結）＝使用者自己離開，用 "navigate" 關彈窗，
    // 各頁會清掉「該開」旗標，回原頁不會自己彈回；同一頁重繪才用 "rerender"（保留旗標，mount() 再補開）。
    // 只比路由本身（# 後、? 前）：?open= 這種同頁參數不算換頁。
    // 批 1 驗收 #12：移到所有提早 return 的分支之前——以前出路畫面、導去第一次使用這幾條路不經過這裡，
    // 開著的確認框換頁後還留著，在別頁按確定照樣執行。出路畫面本身算同一頁（不管網址是哪個），重繪不關確認框。
    const routeKey = recovering ? "recovery" : hash;
    const navigated = routeKey !== lastRenderedRoute;
    // 驗收 C3：開頭記下網址與這一筆紀錄的狀態；畫完要捲動、蓋記號之前比對網址沒變才做——
    // 排隊中的重繪畫完時網址可能已經是下一頁了，不能把這一頁的捲動與記號蓋到別筆紀錄上。
    const startHash = location.hash;
    const traversal = navigated && entryVisited();
    const entryState = currentEntryState();
    if (navigated) { scrollTracking = false; clearTimeout(scrollSaveTimer); }
    lastRenderedRoute = routeKey;
    // v14：forceTop＝不管是不是上一頁，一律回頂端、蓋記號，但不開始記捲動（出路畫面用）
    const settleEntry = (forceTop = false) => {
      if (!navigated) return;
      if (location.hash !== startHash) { lastRenderedRoute = ""; return; }   // 交給排隊的那次重繪當成換頁處理
      const plan = entryScrollPlan(entryState, traversal, forceTop);
      window.scrollTo(0, plan.top);
      markEntry();
      scrollTracking = plan.track;
    };
    // 批 1 驗收 #11：同一頁重繪（例如另一個分頁存檔）會把開著的彈窗關掉再補開，補開時焦點固定跳到第一個欄位；
    // 先記下焦點在哪個欄位、游標在哪，畫完再還回去
    const focusMemo = navigated ? null : rememberModalFocus();
    closeModal(navigated ? "navigate" : "rerender");

    // 雲端記帳批 3（design.md 5.5 出路畫面那一列）：雲端模式但手上還沒有帳本（剛用配對碼加入、快取讀不出來）：
    // 不給本機那幾條出路（另外建立、快照、備份檔），連上就從雲端拿；沒網路時講清楚
    if (cloud.isOn() && (!state || !Array.isArray(state.profiles))) {
      const info = cloud.statusInfo();
      const waiting = info && info.key === "offline" ? "連上網路後會從雲端拿回帳本。" : info && info.tone === "error" ? info.text : "正在從雲端拿帳本…";
      mount.innerHTML = String(stateGate(waiting, () => { location.reload(); }));
      syncModalBackdrop();
      settleEntry(true);
      return;
    }

    // 還沒有帳本：一律先走第一次使用。
    // 帳本讀不出來：給四條出路（批 1 #7、驗收 #1）；其中「從備份檔還原」與「另外建立」借用第一次使用那一頁，所以放行 #/setup。
    if (!state || !Array.isArray(state.profiles)) {
      if (recovering) {
        mount.innerHTML = String(recoveryGate());
        syncModalBackdrop();
        // 驗收 C3：出路畫面這條提早 return 也一樣捲回頂端、蓋記號。
        // v14：一律回頂端（另一個分頁弄壞帳本時，這一筆紀錄可能有記號，會被當成上一頁恢復舊位置）；
        // 出路畫面上的捲動不記，帳本恢復回原頁時用的是進出路畫面前的位置
        settleEntry(true);
        void loadRecoverySnapshots();
        void refreshBrokenCopyText();
        return;
      }
      if (hash !== "#/setup") { location.hash = "#/setup"; return; }
    }
    if (state && Array.isArray(state.profiles) && hash === "#/setup" && (state.profiles || []).length > 0) {
      location.hash = "#/";
      return;
    }

    const route = ROUTES[hash];
    // 孩子裝置：家長區（#/parent、#/parent/investments）一律換成說明卡，不載入家長區的頁面模組（沒有操作碼欄、不能「設定並解鎖」）
    let mod = cloud.isChildDevice() && PARENT_ROUTES.has(hash) ? CHILD_PARENT_PAGE : route.module;
    if (!mod) {
      // v18：新版 SW 已經接管這個分頁（見下面「新版已接管」）：換了路由、或要載入一支還沒載過的模組之前，
      // 整頁重新整理，不要把新版的頁面模組配上記憶體裡的舊版 common.js／store.js。
      // 只在這裡做：同一頁重繪（打字中、背景同步、另一分頁存檔）不重新整理，不會打斷輸入；
      // 換路由時彈窗已經被上面的 closeModal("navigate") 收掉，萬一還開著（沒換路由、重試載入）就先不整理、照常載入。
      // 第一次使用頁與出路畫面不經過這裡（setup.js 靜態載入、出路畫面在 app.js 裡），等下一次進一般頁面才整理。
      if (newVersionTookOver && (navigated || !loadedRoutes.has(route.id)) && !isModalOpen()) {
        location.reload();
        return;
      }
      try {
        mod = await withTimeout(route.load(), ROUTE_LOAD_TIMEOUT_MS, ROUTE_LOAD_TIMEOUT_TEXT);
        loadedRoutes.add(route.id);
      } catch (error) {
        mount.innerHTML = String(stateGate(`這一頁載不進來（${error && error.message ? error.message : "未知的錯誤"}）`, () => { void render(); }));
        return;
      }
    }

    const ctx = buildContext(state);
    /* 整頁重繪時換掉整個 #app 節點：頁面模組在 mount() 裡綁的事件委派會跟著舊節點一起消失，
       不會每重繪一次就疊一層監聽器（模組自己不用管解綁）。 */
    try {
      const next = document.createElement("div");
      next.id = "app";
      next.innerHTML = String(mod.render(ctx));
      mount.replaceWith(next);
      // v2 的殼不用 --dock：貼底補償由 app.css 的 .page-body 直接算（規格 3.1）。
      if (typeof mod.mount === "function") mod.mount(next, ctx);
      applyListHolds(next);   // 驗收中-1：清單停用期還沒過，新畫出來的按鈕照樣停用
      applyCloudHold(next);   // 雲端記帳批 3（design.md 6.1）：沒連上、送出中時 [data-writes] 一律停用
    } catch (error) {
      /* 帳本裡有頁面畫不動的資料：不要卡在骨架或半張畫面，至少留一顆「再試一次」 */
      const current = root();
      if (current) current.innerHTML = String(stateGate(`這一頁畫不出來（${error && error.message ? error.message : "未知的錯誤"}）`, () => { void render(); }));
    }
    syncModalBackdrop();      // 確認框不跟著重繪關掉，新的 #app 要重新鎖住
    restoreModalFocus(focusMemo);
    // 批 5：換頁捲回頂端；同一頁重繪不動捲動位置（深連結 ?open= 自己會在下一拍捲到區塊）
    // 疑問-1：上一頁／下一頁回到這一筆紀錄離開時的位置；點連結、分頁列進新頁才回頂端
    settleEntry();
    updateInstallHint();
  } finally {
    syncTopBar();             // v30：頂端色塊（含雲端狀態那一行）換了新節點，重新量高度寫進 --top-bar-h
    syncKidSwitcher();        // v30：姓名列超過三位可滑時，把選中的那顆捲進看得到的範圍
    rendering = false;
    if (pendingRender) { pendingRender = false; void render(); }
  }
}

function rememberModalFocus() {
  const host = document.getElementById("modal-root");
  const active = document.activeElement;
  if (!host || !active || !active.id || !host.contains(active)) return null;
  let start = null;
  let end = null;
  try { start = active.selectionStart; end = active.selectionEnd; } catch (e) {}   // type=number 沒有游標位置可讀
  return { id: active.id, start, end };
}

function restoreModalFocus(memo) {
  if (!memo || !isModalOpen()) return;
  const host = document.getElementById("modal-root");
  const target = host ? host.querySelector(`#${CSS.escape(memo.id)}`) : null;
  if (!target || target.disabled) return;
  try { target.focus({ preventScroll: true }); } catch (e) {}
  if (typeof memo.start === "number" && typeof memo.end === "number") {
    try { target.setSelectionRange(memo.start, memo.end); } catch (e) {}
  }
}

function buildContext(state) {
  let view = null;
  if (state) {
    try { view = derive(state); } catch (e) { view = null; }
  }
  // 契約第 15 節：profile／profiles 一律拿 derive 過的（有 futurePrincipal、rewardClaimedThisMonth、
  // 只含 active 的常用標的）；derive 失敗才退回 raw。
  const profiles = view ? view.profiles : (state ? state.profiles || [] : []);
  const profile = state ? selectedProfile(profiles, state) : null;
  return {
    state,
    view,
    profile,
    profiles,
    unlocked: safeUnlocked(),
    pinStatus: safePinStatus(),
    navigate,
    refresh,
    chooseProfile,
  };
}

function safeUnlocked() {
  try { return pin.isUnlocked(); } catch (e) { return false; }
}

function safePinStatus() {
  try { return pin.status(); } catch (e) { return "locked"; }
}

// ---------- 帳本讀不出來（批 1 #7；驗收 #1、#3、#8） ----------
// 以前只有「再試一次」，而重新整理永遠讀到同一份壞資料：家長區進不去、連備份都下載不了。
// 這裡給四條出路（快照、備份檔、雲端、另外建立），外加一顆無論如何都在的「下載讀不出來的原始內容」。
// 換帳本之前一律：原始內容要先有安全的副本（另外留存成功，或家長已經下載），雲端同步要先凍結（gist.freezeForLedgerSwap）。
let recoverySnapshots = null;    // null＝讀取中、false＝讀不到快照（瀏覽器資料庫出錯）、[]＝沒有
let bootProblem = "";
let recoveryCloudNote = "";      // 「從雲端拿回」第一按之後的說明（雲端那份有幾筆）

function recoveryDetail() {
  return db.loadError() || bootProblem;
}

function recoverySnapshotList() {
  if (recoverySnapshots === null) return html`<p class="empty-history">正在找這台裝置上的快照…</p>`;
  if (recoverySnapshots === false) return html`<p class="empty-history">${db.SNAPSHOT_READ_ERROR}。</p>`;
  if (!recoverySnapshots.length) return html`<p class="empty-history">這台裝置上沒有快照。</p>`;
  return html`${recoverySnapshots.slice(0, 5).map((record) => html`<div class="parent-row">
      <div><b>${timestampText(record.ts)}</b><small>${[record.reason, typeof record.activities === "number" ? `${record.activities} 筆紀錄` : ""].filter(Boolean).join(" · ")}</small></div>
      <button type="button" data-recovery-snapshot="${record.ts}">還原</button>
    </div>`)}`;
}

function brokenCopyText() {
  switch (db.brokenCopyStatus()) {
    case "preserved": return "讀不出來的原始內容已經另外留存在這台裝置（最多留最近 3 份），換帳本也不會被蓋掉。";
    case "downloaded": return "讀不出來的原始內容你已經下載了一份。";
    case "failed": return "讀不出來的原始內容沒辦法另外留存在這台裝置（瀏覽器資料庫有問題）。換帳本之前，請先按下面這顆鈕下載一份。";
    case "none": return "";
    default: return "正在把讀不出來的原始內容另外留存…";
  }
}

async function refreshBrokenCopyText() {
  await db.ensureBrokenPreserved();
  const node = document.querySelector("[data-recovery-copy]");
  if (node) node.textContent = brokenCopyText();
}

function recoveryCloudButton() {
  const arm = gist.armState("pull");
  const label = arm === "warming" ? "稍等…" : arm === "armed" ? "再按一次：從雲端還原" : "從雲端拿回備份";
  return html`<button type="button" data-recovery="cloud"${arm === "warming" ? raw(" disabled") : ""}>${label}</button>`;
}

function recoveryGate() {
  const detail = recoveryDetail();
  const cloud = gist.cloudOn();
  return stateGate(
    `這台裝置上的帳本讀不出來${detail ? `（${detail}）` : ""}。可以用下面其中一種方式繼續：`,
    () => { location.reload(); },
    html`<div class="recovery-routes">
      <h2>讀不出來的原始內容</h2>
      <p data-recovery-copy>${brokenCopyText()}</p>
      <button type="button" data-recovery="download-raw">下載讀不出來的原始內容</button>
      <h2>從本機快照還原</h2>
      <p>app 每次記帳後都會自動另存一份快照，選一份最近的，就能回到那時候的樣子。</p>
      <div class="device-list" data-recovery-snapshots>${recoverySnapshotList()}</div>
      <h2>從備份檔還原</h2>
      <p>用以前在家長區下載的帳本備份或完整可攜備份（.json）。</p>
      <button type="button" data-recovery="file">選擇備份檔</button>
      ${cloud ? html`<h2>從 GitHub 雲端拿回</h2>
      <p>用雲端那份備份取代讀不出來的帳本。按一下先讀雲端、告訴你有幾筆紀錄，5 秒內再按一次才會換。</p>
      ${recoveryCloudButton()}
      ${recoveryCloudNote && gist.armState("pull") !== "idle" ? html`<p role="status">${recoveryCloudNote}</p>` : ""}` : ""}
      <h2>另外建立新帳本</h2>
      <p>從頭開始記，新帳本不會有以前的紀錄。${cloud ? "雲端那份備份不會被動到，之後會問你要用哪一份。" : ""}</p>
      <button type="button" data-recovery="new">另外建立新帳本</button>
    </div>`,
  );
}

async function loadRecoverySnapshots() {
  try {
    const list = await db.listSnapshots();
    recoverySnapshots = Array.isArray(list) ? list : false;
  } catch (e) {
    recoverySnapshots = false;
  }
  const container = document.querySelector("[data-recovery-snapshots]");
  if (container) container.innerHTML = String(recoverySnapshotList());
}

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const route = target.closest("[data-recovery]");
  const snapshot = target.closest("[data-recovery-snapshot]");
  if (route) void runRecoveryRoute(route.getAttribute("data-recovery"), route);
  else if (snapshot) void restoreRecoverySnapshot(Number(snapshot.getAttribute("data-recovery-snapshot")), snapshot);
});

// 換帳本前的關卡：讀不出來的原始內容要先有安全的副本（另外留存成功，或家長已經下載）。
// store.prepareReplace 換的那一刻還會再驗一次；這裡先擋，家長才不會填完表單才被退回。
async function readyToReplace() {
  if (await db.ensureBrokenPreserved()) return true;
  void refreshBrokenCopyText();
  showStatus("讀不出來的原始內容還沒有安全的副本：請先按「下載讀不出來的原始內容」存一份，再換帳本", "error", { ms: 8000 });
  return false;
}

async function downloadBrokenRaw() {
  const text = db.brokenRaw();
  if (text === null) { showStatus("這台裝置上已經沒有讀不出來的內容了", "waiting"); return; }
  const filename = `小小理財島讀不出來的原始內容-${new Date().toISOString().slice(0, 10)}.txt`;
  try {
    const result = await backup.shareOrDownload(text, filename, { type: "text/plain", title: "小小理財島讀不出來的原始內容" });
    if (result === "share" || result === "download") {
      db.markBrokenDownloaded(text);
      showStatus("已經下載讀不出來的原始內容（.txt）", "success");
    } else if (result === "clipboard") {
      showStatus("下載不了，已經把原始內容複製到剪貼簿；請先貼到備忘錄存起來", "waiting", { ms: 8000 });
    }
  } catch (error) {
    showStatus("下載不了讀不出來的原始內容", "error");
  }
  void refreshBrokenCopyText();
}

// 第四條路（驗收 #1）：沿用家長區同一套「從雲端拿回」——第一按只讀、武裝 5 秒，600ms 內的第二按不算；
// 第二按換之前先存「還原前」（帳本讀不出來時就是先確認原始內容有副本），存不進去就取消。
async function pullRecoveryCloud(button) {
  if (gist.armState("pull") === "idle") {
    if (!(await readyToReplace())) return;
    if (button && button.isConnected) { button.disabled = true; button.textContent = "讀取中…"; }
  }
  const result = await gist.pullFromCloud();
  if (result && result.tooSoon) return;
  if (result && result.applied) {
    recoveryCloudNote = "";
    if (location.hash !== "#/") location.hash = "#/"; else void render();
    return;
  }
  recoveryCloudNote = result && result.armed ? `雲端那份有 ${result.activities} 筆紀錄；5 秒內再按一次就會換成雲端那份` : "";
  void render();
}

async function runRecoveryRoute(kind, button) {
  if (kind === "download-raw") { await downloadBrokenRaw(); return; }
  if (kind === "cloud") { await pullRecoveryCloud(button); return; }
  if (kind === "file") {
    if (!(await readyToReplace())) return;
    gist.freezeForLedgerSwap();
    setup.presetMode("restore");
    location.hash = "#/setup";
    return;
  }
  if (kind !== "new") return;
  const cloudNote = gist.cloudOn() ? "雲端那份備份不會被動到，之後會問你要用哪一份。" : "";
  const ok = await confirmDialog(`新帳本會從零開始，以前的紀錄不會出現在新帳本裡。讀不出來的那份會另外留存在這台裝置（或由你先下載一份），不會刪掉；之後如果找到備份檔，還是可以用「從備份檔還原」換回來。${cloudNote}確定要另外建立嗎？`, {
    title: "另外建立新帳本",
    confirmLabel: "另外建立",
  });
  if (!ok) return;
  if (!(await readyToReplace())) return;
  gist.freezeForLedgerSwap();
  if (button && button.isConnected) button.disabled = true;
  setup.presetMode("create");
  location.hash = "#/setup";
}

async function restoreRecoverySnapshot(ts, button) {
  const ok = await confirmDialog(`要用 ${timestampText(ts)} 的快照取代讀不出來的帳本嗎？讀不出來的那份會先另外留存。`, {
    title: "從本機快照還原",
    confirmLabel: "用這份快照還原",
    danger: true,
  });
  if (!ok) return;
  if (!(await readyToReplace())) return;
  if (button && button.isConnected) { button.disabled = true; button.textContent = "還原中…"; }
  try {
    const restored = await db.restoreSnapshot(ts);
    gist.freezeForLedgerSwap();
    await store.replaceState(restored, "還原本機快照");
    showStatus(`已還原到 ${timestampText(ts)} 的樣子`, "success");
    if (location.hash !== "#/") location.hash = "#/"; else void render();
  } catch (error) {
    showStatus(error && error.message ? error.message : "這份快照讀不出來", "error");
    if (button && button.isConnected) { button.disabled = false; button.textContent = "還原"; }
  }
}

// ---------- 每月獎勵 ----------
// 原本每次 GET /api/state 都會跑一次；單機版改成開機與回到前景時各跑一次。
// 雲端記帳批 3（design.md 3.1）：雲端模式下每月獎勵由雲端發，這台不跑（store 那邊也會擋）
async function runMonthlyRewards() {
  if (cloud.isOn()) return;
  if (!readState()) return;
  try { await store.ensureMonthlySavingsRewards(); } catch (e) {}
}

// ---------- 自動行情 ----------
// 規則照 app/money-state-cache.tsx 的 refreshAutomaticMarketQuotes：
// 有 TWD、四到六位數字代號的持股才問；30 分鐘內最多一次；旗標存 localStorage，換分頁也算數。
const AUTO_QUOTE_RETRY_AFTER_MS = 30 * 60_000;
const AUTO_QUOTE_STORAGE_KEY_PREFIX = "money-island-auto-quote";
let automaticQuoteInFlight = null;
let lastAutomaticQuoteAttemptAt = 0;

async function refreshAutomaticMarketQuotes() {
  const state = readState();
  if (!state) return;
  if (cloud.isChildDevice()) return;   // 孩子裝置不寫行情（雲端也不准）；家長裝置抓到的行情會推過來
  // 雲端記帳批 3（design.md 3.2）：還沒連上就先不抓（不然 30 分鐘的旗標白白用掉）；連上時（cloud 狀態變 ready）會再叫一次
  if (cloud.isOn()) { const info = cloud.statusInfo(); if (!info || info.held) return; }
  const hasSupportedHolding = (state.holdings || []).some((holding) =>
    String(holding.currency || "").toUpperCase() === "TWD" && /^\d{4,6}$/.test(String(holding.symbol || "").trim()),
  );
  const storageKey = `${AUTO_QUOTE_STORAGE_KEY_PREFIX}:${(state.family && state.family.id) || "current"}`;
  let storedAttemptAt = 0;
  try {
    storedAttemptAt = Number(window.localStorage.getItem(storageKey)) || 0;
  } catch {
    // Some privacy modes disable local storage; the in-memory guard still applies.
  }
  const mostRecentAttemptAt = Math.max(lastAutomaticQuoteAttemptAt, storedAttemptAt);
  if (!hasSupportedHolding || automaticQuoteInFlight || Date.now() - mostRecentAttemptAt < AUTO_QUOTE_RETRY_AFTER_MS) return;

  lastAutomaticQuoteAttemptAt = Date.now();
  try {
    window.localStorage.setItem(storageKey, String(lastAutomaticQuoteAttemptAt));
  } catch {
    // The quote refresh can safely continue without local storage.
  }
  const request = store.refreshTwseClosingPrices({ mode: "auto" })
    .catch(() => undefined)
    .finally(() => {
      if (automaticQuoteInFlight === request) automaticQuoteInFlight = null;
    });
  automaticQuoteInFlight = request;
  await request;
}

// ---------- 回到前景 ----------
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  void (async () => {
    await runMonthlyRewards();
    await refreshAutomaticMarketQuotes();
  })();
});

// ---------- Service Worker：離線 + 新版提示 ----------
// v18（驗收 45bce23）「新版已接管」：sw.js 安裝完就 skipWaiting＋clients.claim，開著的舊版分頁會被新版 SW 接手。
// 這個分頁已經載入的模組（app.js、common.js、store.js…）還是舊版，之後才延遲載入的頁面模組（parent.js 等）卻是新版——
// 新版 parent.js 配舊版 common.js 時，common.PIN_INPUT_ATTRS 是 undefined，家長操作碼欄就變成明碼。
// 所以一偵測到新版 SW 接管，就記下 newVersionTookOver；render() 在下一次換路由或載入還沒載過的頁面模組之前
// 改成 location.reload() 整頁重新整理，讓所有模組同一版。不在偵測到的當下就整理：使用者可能正在填表或開著彈窗。
// 只認「開機時就已經被 SW 控制」的分頁：第一次安裝時 clients.claim() 也會觸發 controllerchange，
// 那時候頁面本來就是從網路載的、沒有混版，整理只會白白吃掉「帳本建好了」這種提示。
// 標記只在記憶體裡：整理完的新頁面開機時就被新版控制，不會再觸發，不會一直重新整理。
const bootControlled = (() => {
  try { return Boolean("serviceWorker" in navigator && navigator.serviceWorker.controller); } catch (e) { return false; }
})();
let newVersionTookOver = false;

function registerServiceWorker() {
  if ("serviceWorker" in navigator && /^https?:/.test(location.protocol)) {
    // 不放進 load 裡：瀏覽器自己在導覽時檢查更新，新版可能在 load 之前就接管
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (bootControlled) newVersionTookOver = true;
    });
    addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
      navigator.serviceWorker.addEventListener("message", e => {
        if (e.data && e.data.type === "shell-updated") {
          // sw.js 只在換掉舊版快取（＝升級）時發這個；它發的時候 clients.claim() 已經做完
          newVersionTookOver = true;
          showStatus("有新版本", "waiting", { ms: 8000, action: "更新", onAction: () => location.reload() });
        }
      });
    });
  }
}

// 批 4：雲端說 app 版本太舊（upgrade_required）時，狀態列的「更新」鈕。先請 SW 檢查一次新版（有的話等它接管，最多 10 秒），
// 再整頁重新整理；沒有 SW（或檢查失敗）就直接重新整理
async function updateAppNow() {
  try {
    const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (registration) {
      await Promise.race([registration.update(), new Promise((resolve) => setTimeout(resolve, 5000))]);
      if (registration.installing || registration.waiting) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
          setTimeout(resolve, 10000);
        });
      }
    }
  } catch (e) {}
  location.reload();
}

function setupCloudUpdateButton() {
  document.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-cloud-update]") : null;
    if (!button || button.disabled) return;
    button.disabled = true;
    button.textContent = "更新中…";
    void updateAppNow();
  });
}

// ---------- 非主畫面模式的提示 ----------
const isStandalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function updateInstallHint() {
  const el = document.getElementById("install-hint");
  if (!el) return;
  const state = readState();
  const dismissed = !!(state && state.meta && state.meta.installHintDismissed);
  // 稽核批 3：第一次使用頁在 iOS 的 Safari 分頁裡已經有一張講得更清楚的說明卡（setup.js），不再疊一條
  const setupWarned = currentHash() === "#/setup" && backupStatus.needsTabWarning(backupStatus.currentEnv());
  el.hidden = !(isIos && !isStandalone && !dismissed) || setupWarned;
  // 2026-12 孩子裝置驗收：孩子裝置不講「偶爾還是要備份喔」（備份在家長裝置做）
  const backupNote = el.querySelector("[data-install-hint-backup]");
  if (backupNote) backupNote.hidden = cloud.isChildDevice();
}

function setupInstallHint() {
  const close = document.getElementById("install-hint-close");
  if (!close) return;
  close.addEventListener("click", () => {
    const el = document.getElementById("install-hint");
    if (el) el.hidden = true;
    const state = readState();
    // 雲端記帳批 3（design.md 2.5）：雲端模式下只記在這台的裝置欄位，不 commit（雲端模式的 commit 會丟錯）
    if (state && cloud.isOn()) {
      try { cloud.setDeviceField("installHintDismissed", true); } catch (e) {}
    } else if (state) {
      if (!state.meta) state.meta = {};
      state.meta.installHintDismissed = true;
      try { store.commit("關閉安裝提示"); } catch (e) {}   // 存不進去時 db.save 自己會提示，頁首也有常駐標記
    }
  });
}

// ---------- 鍵盤 ----------
/* iOS 的鍵盤不會把版面推上去，只會縮小可視範圍，
   所以貼在底部的面板與 sheet 會躲到鍵盤後面。用 visualViewport 自己把它們頂起來。 */
function setupKeyboardLift() {
  const vv = window.visualViewport;
  if (!vv) return;
  const apply = () => {
    const lift = Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
    const up = lift > 60;
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--kb", (up ? lift : 0) + "px");
    // v29：鍵盤開著時抽屜的最高高度＝可視區高度（app.css .modal）；收起時拿掉，回到 100dvh
    if (up) rootStyle.setProperty("--vv-h", Math.round(vv.height) + "px");
    else rootStyle.removeProperty("--vv-h");
    // 驗收 C5：彈窗開著時吐司貼在畫面上方；鍵盤把可視區往下推（offsetTop）時跟著往下，不被推出可視區
    rootStyle.setProperty("--vv-top", Math.max(0, Math.round(vv.offsetTop || 0)) + "px");
    if (up) keepFocusInSheet();
  };
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  // 聚焦時鍵盤可能已經開著（換欄位）：等這一格畫完再對一次
  document.addEventListener("focusin", (event) => {
    if (event.target instanceof Element && event.target.closest(".modal")) requestAnimationFrame(keepFocusInSheet);
  });
  apply();
}

/* v29：抽屜裡正在打字的欄位捲到抽屜看得到的範圍中間。只捲抽屜自己（scrollIntoView 會連整頁一起捲，跟 iOS 自己的捲動打架）。
   欄位已經整個看得到就不動。 */
function keepFocusInSheet() {
  const field = document.activeElement;
  if (!(field instanceof Element) || !field.matches("input, select, textarea")) return;
  const sheet = field.closest(".modal");
  if (!sheet) return;
  const box = sheet.getBoundingClientRect();
  const rect = field.getBoundingClientRect();
  if (rect.top >= box.top + 8 && rect.bottom <= box.bottom - 8) return;
  sheet.scrollTop += (rect.top + rect.height / 2) - (box.top + box.height / 2);
}

/* 跟系統要「持久儲存」：讓 iOS/瀏覽器少一個自動清掉資料的理由。
   稽核批 3：改成開機就要（以前等第一次觸控），結果記下來給家長區備份卡片顯示；
   要不到的話 backup-status.js 會在第一次觸控時再要一次（有些瀏覽器要使用者動過才答應） */
function askPersist() {
  void backupStatus.requestPersist().catch(() => {});
}

// ---------- 開機 ----------
// 讀帳本進 store：讀不出來、或放進去時排序就炸，都當成「讀不出來」（批 1 #7），由 render 顯示出路畫面。
function hydrateFromStorage() {
  bootProblem = "";
  try {
    store.hydrate(db.load());
  } catch (error) {
    bootProblem = error && error.message ? error.message : "內容不是帳本";
    db.markBroken(bootProblem);
    store.hydrate(null);
  }
}

// 另一個分頁改了帳本（批 1 #4）：重讀、重繪；正開著彈窗的話說一聲，免得家長以為自己填的東西被吃掉。
// 驗收 B1：雲端設定（凍結、中斷連線）也一起重讀，不拿記憶體裡的舊設定繼續上傳。
// 驗收 B2：兩個分頁同時存檔、這個分頁那一筆被另一個分頁蓋掉（db 判斷 lostWrite）：明確講出來，不靜默消失。
function reloadFromOtherTab(event, info = {}) {
  // 雲端記帳批 3（design.md 5.0）：雲端模式下不理本機帳本鑰匙的事件（每個分頁各自從自己的連線拿新帳本；
  // 模式切換只靠 cloud 鑰匙的事件整頁重新整理，cloud.js 自己在聽）
  if (cloud.isOn()) return;
  const hadModal = isModalOpen();
  gist.reloadGistFromStorage();
  hydrateFromStorage();          // hydrate 會通知 subscribe → refresh 整頁重繪
  if (info.lostWrite) showStatus(db.LOST_WRITE_ERROR, "error", { ms: 9000 });
  else if (hadModal) showStatus("另一個分頁更新了帳本，畫面已重新整理", "waiting", { ms: 6000 });
}

async function boot() {
  // v18：跟 index.html 的保險計時器說「模組都載到了、開機了」，15 秒後就不會換成「沒有載完整」的重試卡。
  // 走到這一行＝app.js 與它靜態匯入的每一支模組都載好、執行完了。
  window.__appBooted = true;
  // v18：殼的版本。延遲載入的頁面模組拿它跟自己的 BUILD 比，不一樣就整頁重新整理一次（見 build.js）
  window.__APP_BUILD = BUILD;
  // 雲端記帳批 3（design.md 5.0）：有 cloud 鑰匙＝雲端模式，帳本從雲端快取放進 store、接著連線；本機帳本鑰匙不讀。
  // 沒有：走原本的路，一行都不變（cloud.boot 只順手清掉停止到一半留下的快取與裝置欄位）。
  setCloudLedgerProvider(() => cloud.statusInfo());
  setChildDeviceProvider(() => cloud.isChildDevice());
  let cloudReady = false;
  cloud.onStatus((info) => {
    applyCloudHold(document);
    const line = document.querySelector("[data-cloud-status]");
    if (line && info) { line.textContent = info.text; line.dataset.tone = info.tone; }
    // 批 4：狀態列的「更新」鈕、家長區雲端卡片的狀態、資料與備份的狀態膠囊，跟頁首那一行同一個狀態（不整頁重繪）
    if (line && line.parentElement && info) line.parentElement.dataset.tone = info.tone;
    const update = document.querySelector("[data-cloud-update]");
    if (update) update.hidden = !(info && info.update);
    if (info) {
      document.querySelectorAll("[data-cloud-card-status]").forEach((node) => { node.textContent = info.text; node.dataset.tone = info.tone; });
      const state = readState();
      document.querySelectorAll("[data-backup-status-text]").forEach((node) => {
        node.textContent = backupStatusText(state);
        const pill = node.closest(".backup-status");
        if (pill) pill.classList.toggle("is-failed", backupHealthFailed(state));
      });
    }
    const nowReady = Boolean(info && !info.held);
    if (nowReady && !cloudReady) void refreshAutomaticMarketQuotes();
    cloudReady = nowReady;
  });
  const cloudMode = cloud.boot({
    // design.md 6.2：別台的推送剛好碰到開著的彈窗，照 reloadFromOtherTab 的寫法說一聲
    // F6：別台換了整份帳本（state 帶 replaced:true）不論有沒有彈窗都講，而且久一點（說快照在哪）
    onRemoteUpdate: (msg) => {
      const hadModal = isModalOpen();
      const replaced = Boolean(msg && msg.replaced === true);
      return () => {
        if (replaced) showStatus(cloud.REPLACED_NOTICE, "waiting", { ms: 12000 });
        else if (hadModal) showStatus("另一台裝置更新了帳本，畫面已重新整理", "waiting", { ms: 6000 });
      };
    },
  });
  const cloudNotice = cloud.takeNotice();
  if (cloudNotice) showStatus(cloudNotice, "success", { ms: 8000 });
  // 先把 localStorage 的帳本放進 store（不回寫）；讀不到就維持 null，render 會導去第一次使用。
  if (!cloudMode) hydrateFromStorage();
  // 批 2 B：舊版留在 localStorage 的 .broken 搬進 IndexedDB；確定存進去才移除，存不進去就留著
  void db.migrateLegacyBroken().catch(() => {});
  gist.loadGist();
  gist.setRefreshHandler(() => { void refresh(); });
  store.subscribe(() => { void refresh(); });
  db.watchExternalChanges(reloadFromOtherTab);
  window.addEventListener("hashchange", () => { void render(); });
  registerServiceWorker();
  setupCloudUpdateButton();
  setupInstallHint();
  setupKeyboardLift();
  askPersist();
  // 稽核批 3：還沒有帳本（會走第一次使用頁）時測一次是不是私密瀏覽；結果回來直接打開頁面上的警告
  if (!readState()) void backupStatus.detectPrivateMode().catch(() => {});

  if (readState()) await runMonthlyRewards();
  await render();
  /* 開 app 也排一次，把上次沒傳成的補上；待決的回音先靜默比對。
     帳本讀不出來時不排：沒有東西可以傳，傳了只會蓋掉雲端那份（批 1 #1；syncCloud 自己也會再擋一次） */
  if (gist.cloudOn() && readState()) { gist.retryEcho().catch(() => {}); gist.scheduleCloudSync(); }
  void refreshAutomaticMarketQuotes();
}

void boot();
