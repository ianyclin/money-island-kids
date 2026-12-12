// 小小理財島 PWA：第一次使用（取代舊站的家庭入口 app/family-access/page.tsx）。
// 單機版沒有家庭代碼、家庭密碼、離線救援碼、信任裝置與 ChatGPT 登入，文案照這個前提改寫。
//
// v2 重做（notes/redesign-v2/spec.md 5.6）：這一頁不用 appShell，置中一張 .card（max-width 480），
// 內容是品牌、一句話、.segmented「建立新帳本／從備份還原」與表單；
// 欄位、驗證與還原流程（inspect → 摘要 → 確認 → restore）一律沿用。

import { html, raw } from "../util.js";
import { freshState } from "../state.js";
import * as store from "../store.js";
import * as pin from "../pin.js";
import * as backup from "../backup.js";
import * as gist from "../gist.js";
import * as db from "../db.js";
import { field, infoTip, showStatus, timestampText, PIN_INPUT_ATTRS } from "./common.js";
import * as backupStatus from "../backup-status.js";
import * as cloudCard from "./cloud-card.js";

// 稽核批 3：iOS 在 Safari 分頁（不是主畫面 app）打開第一次使用頁時，頁首先講清楚兩邊資料不相通。
// 不擋表單；「我知道了，仍要在這裡用」記在 sessionStorage，只對這次有效。
function tabWarningCard() {
  if (!backupStatus.showTabWarning()) return "";
  return html`<section class="setup-warning" role="note" data-tab-warning>
      <p>${backupStatus.TAB_WARNING_TEXT}</p>
      <button type="button" class="btn btn-secondary btn-block" data-tab-warning-ok>${backupStatus.TAB_WARNING_DISMISS}</button>
    </section>`;
}

// 私密瀏覽偵測是非同步的：先畫成隱藏，結果回來由 backup-status.js 直接打開（不整頁重繪）
function privateWarning() {
  const shown = backupStatus.privateModeStatus() === true;
  return html`<p class="setup-warning setup-private-warning" role="alert" data-private-warning ${shown ? "" : raw("hidden")}>${backupStatus.PRIVATE_WARNING_TEXT}</p>`;
}

// 頁面自己的 UI 狀態放模組層級：重繪之後 render 讀回來，使用者不會被踢出流程。
let mode = "create";          // "create" | "restore" | "cloud"（"cloud" 只在這台裝置還留著雲端設定時出現）
let error = "";
let busy = "";                // ""｜"create"｜"inspect"｜"restore"｜"cloud"
let summary = null;           // backup.inspect() 的結果
let parsed = null;            // 選到的備份檔內容
let cloudNote = "";           // 「從雲端拿回」第一按之後的說明（雲端那份有幾筆）
// v16（作者 iPhone 回報：按「建立帳本」後打的字全被清空）：表單草稿照家長區「新增小朋友」的做法記在模組層級，
// 任何重繪（出錯、忙碌、另一分頁的 storage 事件、雲端同步）之後 render 讀回來。建立或還原成功才清空。
const EMPTY_DRAFTS = { familyName: "", kid1: "", kid2: "", kid3: "", savingsRate: "30", createPin: "", createPinAgain: "", restorePin: "", restorePinAgain: "",
  joinCode: "", joinLabel: "", joinPin: "", joinPinAgain: "" };
let drafts = { ...EMPTY_DRAFTS };
let errorAt = "";             // ""｜"create"｜"restore"：錯誤要畫在哪一張表單的送出鈕旁邊（"" 畫在卡片最下面）
let errorHint = "";           // 錯誤下面的第二行說明
let scrollToError = false;    // 送出出錯後的那一次重繪捲到錯誤；背景重繪不捲

// 批 2 A：帳本不在了、雲端設定（money-island.v1.gist）卻還在——這台裝置之前接過雲端備份。
// 這時候建立新帳本或從備份檔還原，雲端那份不准被自動覆蓋；另外多給一條「從 GitHub 雲端拿回」。
function cloudLeft() {
  try { return gist.cloudOn(); } catch (e) { return false; }
}

function currentMode() {
  return mode === "cloud" && !cloudLeft() ? "create" : mode;
}

function needsPinSetup() {
  try { return pin.status() === "setup"; } catch (e) { return true; }
}

// v18：操作碼三態——"setup"＝這台裝置沒有操作碼；"replace"＝有操作碼、但 localStorage 完全沒有帳本鍵
// （這次輸入的直接取代舊的，不驗、不計錯誤次數）；"existing"＝有操作碼、帳本鍵也在但讀不出來
// （出路畫面帶來另建／還原的情況），維持要舊碼。每次畫面與送出都重算：另一個分頁可能剛建好帳本。
function pinMode() {
  if (needsPinSetup()) return "setup";
  let ledgerKey = true;
  try { ledgerKey = db.hasState(); } catch (e) { ledgerKey = true; }
  return ledgerKey ? "existing" : "replace";
}

// 帳本讀不出來的出路畫面（app.js）帶家長來這裡時，直接切到對應的那一條路。
export function presetMode(next) {
  mode = next === "restore" ? "restore" : "create";
  clearPinDrafts();
  clearError();
  summary = null;
  parsed = null;
}

// v18：換一條路進來（出路畫面帶來、從雲端拿回成功）時操作碼草稿一律清掉；家庭名稱、孩子、比例的草稿留著
function clearPinDrafts() {
  for (const key of ["createPin", "createPinAgain", "restorePin", "restorePinAgain", "joinPin", "joinPinAgain"]) drafts[key] = "";
}

function clearError() {
  error = "";
  errorAt = "";
  errorHint = "";
}

// 錯誤畫在送出鈕下面（role="alert"）；errorHint 是第二行說明
function errorBlock(spot) {
  if (!error || (spot !== null && errorAt !== spot)) return "";
  return html`<div class="setup-error" role="alert" data-setup-error>
      <p class="form-error">${error}</p>
      ${errorHint ? html`<p class="setup-help" data-setup-error-hint>${errorHint}</p>` : ""}
    </div>`;
}

// 送出當下先把表單上看得到的值全部記進草稿：瀏覽器自動填入不一定會發 input 事件
function captureDrafts(form) {
  if (!form) return;
  for (const element of Array.from(form.elements)) {
    const key = element.getAttribute && element.getAttribute("data-setup-draft");
    if (key && Object.prototype.hasOwnProperty.call(drafts, key)) drafts[key] = String(element.value ?? "");
  }
}

function pinFields(prefix) {
  return html`${field({
      label: "家長操作碼",
      input: html`<input class="input" ${PIN_INPUT_ATTRS} pattern="[0-9]{4,8}" name="${prefix}Pin" data-setup-draft="${prefix}Pin" value="${drafts[`${prefix}Pin`]}" placeholder="4–8 位數字" required>`,
    })}
    ${field({
      label: "再輸入一次",
      input: html`<input class="input" ${PIN_INPUT_ATTRS} pattern="[0-9]{4,8}" name="${prefix}PinAgain" data-setup-draft="${prefix}PinAgain" value="${drafts[`${prefix}PinAgain`]}" placeholder="再打一次同樣的數字" required>`,
    })}`;
}

export function render() {
  const shown = currentMode();
  const cloud = cloudLeft();
  // 表單送出的錯誤畫在那張表單的送出鈕旁邊；表單沒畫出來（換了分頁、還沒選檔）或其他錯誤畫在卡片最下面
  const placed = (errorAt === "create" && shown === "create") || (errorAt === "restore" && shown === "restore" && Boolean(summary))
    || (errorAt === "join" && shown === "join");
  return html`<main class="setup-page">
    <section class="card setup-card">
      ${tabWarningCard()}
      ${privateWarning()}
      <div class="setup-brand">
        <span class="brand-mark" aria-hidden="true">¢</span>
        <div><strong>小小理財島</strong><small>第一次使用</small></div>
      </div>

      <div class="card-head">
        <span class="kicker">這台裝置的帳本</span>
        ${infoTip(html`帳本先存在這台裝置裡。孩子不需要帳號，家長只要記得一組操作碼。建好之後可以在家長區下載備份檔，換手機時整份拿回來；也可以開啟 GitHub 自動備份（備份一份到你的 GitHub），或開啟雲端記帳（帳本存在雲端，家裡每台裝置記同一本）。`, { label: "第一次使用說明", align: "right" })}
      </div>
      ${shown === "join" ? html`<h1 class="setup-title" data-setup-title="join">加入一次，<br><em>家裡每台記同一本。</em></h1>
      <p class="setup-copy">加入後，零用錢、夢想罐、投資紀錄都存在雲端，家裡每台裝置記的是同一本；沒有網路時只能看、不能記。</p>`
        : html`<h1 class="setup-title">建立一次，<br><em>這台裝置就會一直記得。</em></h1>
      <p class="setup-copy">零用錢、夢想罐、投資紀錄都存在這支手機或平板上；離線也打得開。記得偶爾在家長區下載一份備份帶出去。</p>`}

      <div class="segmented" aria-label="${cloud ? "第一次使用的三條路" : "第一次使用的兩條路"}">
        <button type="button" data-mode="create" aria-pressed="${shown === "create" ? "true" : "false"}">建立新帳本</button>
        <button type="button" data-mode="restore" aria-pressed="${shown === "restore" ? "true" : "false"}">從備份還原</button>
        ${cloud ? html`<button type="button" data-mode="cloud" aria-pressed="${shown === "cloud" ? "true" : "false"}">從雲端拿回</button>` : ""}
        ${joinAllowedHere() ? html`<button type="button" data-mode="join" aria-pressed="${shown === "join" ? "true" : "false"}">用配對碼加入</button>` : ""}
      </div>
      ${shown === "create" ? createForm(cloud) : shown === "restore" ? restoreForm() : shown === "join" ? joinForm() : cloudForm()}
      ${placed ? "" : errorBlock(null)}
    </section>
  </main>`;
}

function pinHelp() {
  const how = pinMode();
  if (how === "replace") return html`<p class="setup-help" data-setup-pin-replace>${REPLACE_PIN_TEXT}</p>`;
  if (how === "existing") return html`<p class="setup-help">這台裝置已經設定過家長操作碼，請輸入原本那一組。</p>`;
  return "";
}

function createForm(cloud) {
  return html`<h2 class="setup-subtitle">建立新帳本</h2>
    <p class="setup-copy">填好之後就可以開始記帳。之後在家長區都能改：孩子的名字、照片、預先儲蓄比例、還可以再加或移除小朋友。</p>
    <form data-form="create" novalidate>
      ${field({ label: "家庭名稱", input: html`<input class="input" name="familyName" data-setup-draft="familyName" value="${drafts.familyName}" placeholder="例如：小樹家" maxlength="30" required>` })}
      <div class="field">
        <span class="field-label">小朋友的名字（至少一位，空白的會略過）</span>
        <div class="setup-kid-grid">
          <label class="sr-only" for="setup-kid-1">小朋友 1</label><input class="input" id="setup-kid-1" name="kid" data-setup-draft="kid1" value="${drafts.kid1}" placeholder="小朋友 1" maxlength="12">
          <label class="sr-only" for="setup-kid-2">小朋友 2</label><input class="input" id="setup-kid-2" name="kid" data-setup-draft="kid2" value="${drafts.kid2}" placeholder="小朋友 2" maxlength="12">
          <label class="sr-only" for="setup-kid-3">小朋友 3</label><input class="input" id="setup-kid-3" name="kid" data-setup-draft="kid3" value="${drafts.kid3}" placeholder="小朋友 3" maxlength="12">
        </div>
      </div>
      ${pinHelp()}
      ${pinFields("create")}
      ${field({ label: "預先儲蓄比例", input: html`<input class="input" type="number" name="savingsRate" data-setup-draft="savingsRate" value="${drafts.savingsRate}" min="0" max="100" step="5" inputmode="numeric" required>` })}
      <p class="setup-help">零用錢進來時，這個比例會先留給未來（存進爸媽銀行），其餘由孩子自己安排。預設 30%，以 5% 為單位。</p>
      <div class="form-actions">
        <button class="btn btn-primary btn-block" ${busy === "create" ? raw("disabled") : ""}>${busy === "create" ? "建立中…" : "建立帳本"}</button>
      </div>
      ${errorBlock("create")}
      ${cloud ? html`<p class="setup-help" data-setup-cloud-note>這台裝置之前接過雲端備份；建立新帳本不會動到雲端那份，之後會問你要用哪一份</p>` : ""}
    </form>`;
}

function cloudButton() {
  if (busy === "cloud") return html`<button type="button" class="btn btn-primary btn-block" data-setup-cloud disabled>讀取中…</button>`;
  const arm = gist.armState("pull");
  const label = arm === "warming" ? "稍等…" : arm === "armed" ? "再按一次：從雲端還原" : "從雲端拿回備份";
  return html`<button type="button" class="btn btn-primary btn-block" data-setup-cloud${arm === "warming" ? raw(" disabled") : ""}>${label}</button>`;
}

function cloudForm() {
  return html`<h2 class="setup-subtitle">從 GitHub 雲端拿回</h2>
    <p class="setup-copy">這台裝置之前接過 GitHub 雲端備份。按一下先讀雲端、告訴你有幾筆紀錄，5 秒內再按一次才會換成雲端那份。</p>
    <div class="form-actions">${cloudButton()}</div>
    ${cloudNote && gist.armState("pull") !== "idle" ? html`<p class="setup-help" role="status">${cloudNote}</p>` : ""}`;
}

// 雲端只接受 island.sanbaofang.com（與本機開發）：舊網址不顯示「用配對碼加入」，免得按了才因為網址不對而失敗
function joinAllowedHere() {
  const { origin, hostname } = location;
  return origin === "https://island.sanbaofang.com" || hostname === "localhost" || hostname === "127.0.0.1";
}

// 雲端記帳批 3（design.md 5.2）：另一台已經開了雲端記帳，這台用配對碼加入。
// 孩子裝置（2026-12）：配對碼送出去才知道這台是家長裝置還是孩子裝置，所以分兩步——
//   第一步：配對碼＋這台名稱 → 送出（cloud.claimCode，碼就用掉了、這台在雲端登記好了）
//   孩子裝置：不設家長操作碼，直接加入、進首頁。家長裝置而且這台還沒有操作碼（setup／replace）：
//   第二步當場設一組（9.4 Q6），設好才寫雲端鑰匙。第二步的登記資料只在記憶體（joinClaim）：沒設就關掉 app，
//   這台在雲端會多一筆沒人用的裝置，要請家長在裝置清單移除、重拿一組配對碼
let joinClaim = null;

function joinForm() {
  if (joinClaim) return joinPinForm();
  return html`<h2 class="setup-subtitle">加入家人的雲端帳本</h2>
    <p class="setup-copy">在已經開了雲端記帳的那台裝置，到家長區「雲端記帳」按「讓另一台加入」，把畫面上的 6 位數配對碼打在這裡（10 分鐘內有效）。加入後這台跟家人記的是同一本，沒網路時只能看、不能記。</p>
    <form data-form="join" novalidate>
      ${field({ label: "配對碼（6 位數字）", input: html`<input class="input" name="joinCode" data-setup-draft="joinCode" value="${drafts.joinCode}" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="例如 123456" required>` })}
      ${field({ label: "這台裝置的名稱", input: html`<input class="input" name="joinLabel" data-setup-draft="joinLabel" value="${drafts.joinLabel}" maxlength="40" placeholder="例如：媽媽的 iPhone">` })}
      ${pinMode() === "existing" ? "" : html`<p class="setup-help">家長裝置的配對碼：加入時會請你設一組家長操作碼。孩子裝置的配對碼：不用設，直接加入。</p>`}
      ${joinNote ? html`<p class="setup-help" role="status" data-setup-join-cancelled>${joinNote}</p>` : ""}
      <div class="form-actions">
        <button class="btn btn-primary btn-block" ${busy === "join" ? raw("disabled") : ""}>${busy === "join" ? "加入中…" : "加入"}</button>
      </div>
      ${errorBlock("join")}
    </form>`;
}

// 第二步（家長裝置、這台還沒有操作碼）：配對碼已經用掉了，設好操作碼就加入
function joinPinForm() {
  const how = pinMode();
  return html`<h2 class="setup-subtitle" data-setup-join-pin>這台是家長裝置：設一組家長操作碼</h2>
    <p class="setup-copy">配對碼對了。每台裝置的家長操作碼各自設定；先設一組，孩子拿到這台也不能自己核准。設好就加入。</p>
    <form data-form="join-pin" novalidate>
      ${how === "replace" ? html`<p class="setup-help" data-setup-pin-replace>${REPLACE_PIN_TEXT}</p>` : ""}
      ${pinFields("join")}
      <div class="form-actions">
        <button class="btn btn-primary btn-block" ${busy ? raw("disabled") : ""}>${busy === "join" ? "加入中…" : "設定並加入"}</button>
        <button type="button" class="btn btn-secondary btn-block" data-setup-join-cancel ${busy ? raw("disabled") : ""}>${busy === "join-cancel" ? "取消中…" : "取消"}</button>
      </div>
      ${errorBlock("join")}
    </form>`;
}

// 2026-12 孩子裝置驗收：第二步按「取消」＝把剛領到的這台在雲端撤銷（配對碼已經用掉了），回第一步並說明。
// 撤銷沒成功（沒網路、雲端出錯）：留在第二步、講錯誤，可以再按一次
export const JOIN_CANCELLED_TEXT = "已取消，這組配對碼已經用掉，要再加入請重新產生";
let joinNote = "";

async function cancelJoin(ctx) {
  if (busy || !joinClaim) return;
  clearError();
  try {
    busy = "join-cancel";
    ctx.refresh();
    await cloudCard.cancelJoinFromSetup(joinClaim);
    joinClaim = null;
    drafts.joinCode = "";
    clearPinDrafts();
    joinNote = JOIN_CANCELLED_TEXT;
    busy = "";
    ctx.refresh();
  } catch (caught) {
    joinFailed(caught, ctx);
  }
}

function joinFailed(caught, ctx) {
  busy = "";
  error = caught instanceof Error && caught.message ? caught.message : "加入失敗";
  errorAt = "join";
  scrollToError = true;
  ctx.refresh();
}

async function joinLedger(form, ctx) {
  if (busy) return;
  captureDrafts(form);
  clearError();
  joinNote = "";
  try {
    busy = "join";
    ctx.refresh();
    const claimed = await cloudCard.claimFromSetup({ code: drafts.joinCode, label: drafts.joinLabel });
    // 孩子裝置、或這台本來就有操作碼（帳本讀不出來的出路畫面帶來的）：直接加入。成功會整頁重新整理（cloud.finishJoin）
    if (claimed.role === "child" || pinMode() === "existing") {
      await cloudCard.finishJoinFromSetup(claimed);
      return;
    }
    joinClaim = claimed;
    busy = "";
    ctx.refresh();
  } catch (caught) {
    joinFailed(caught, ctx);
  }
}

async function joinWithPin(form, ctx) {
  if (busy || !joinClaim) return;
  captureDrafts(form);
  clearError();
  try {
    const how = pinMode();
    const parentPin = how !== "existing" ? readPin(form, "join") : "";
    busy = "join";
    ctx.refresh();
    await cloudCard.finishJoinFromSetup(joinClaim, { parentPin, replacePin: how === "replace" });
  } catch (caught) {
    joinFailed(caught, ctx);
  }
}

function restoreForm() {
  return html`<h2 class="setup-subtitle">從備份檔還原</h2>
    <p class="setup-copy">選一份以前下載的帳本備份或完整可攜備份（.json）。還原會用備份的內容取代這台裝置上的帳本。從舊網站或舊手機搬家，選完整可攜備份檔（.json）。</p>
    <label class="backup-file-label">選擇備份檔<input class="input file-input" type="file" accept="application/json,.json" data-backup-file ${busy ? raw("disabled") : ""}></label>
    ${busy === "inspect" ? html`<p class="setup-help">正在檢查備份內容…</p>` : ""}
    ${summary ? html`<div class="restore-summary">
      <b>${summary.family && summary.family.name ? summary.family.name : "（沒有家庭名稱）"} · ${timestampText(summary.exportedAt)}</b>
      <small>${summary.portable ? `完整可攜備份${summary.photoCount ? `，包含 ${summary.photoCount} 張照片` : ""}` : "帳本備份"}</small>
      <small>${summary.counts.profiles} 位孩子、${summary.counts.activities} 筆紀錄、${summary.counts.dreams} 個夢想、${summary.counts.holdings} 個投資標的</small>
      <form data-form="restore" novalidate>
        ${pinMode() === "setup" ? html`<p class="setup-help">備份檔裡不含家長操作碼（它從來不會被匯出）。先設定一組，還原完就能用它解鎖家長區。</p>${pinFields("restore")}` : ""}
        ${pinMode() === "replace" ? html`<p class="setup-help" data-setup-pin-replace>${REPLACE_PIN_TEXT}</p>${pinFields("restore")}` : ""}
        <div class="form-actions">
          <button class="btn btn-primary btn-block restore-button" ${busy === "restore" ? raw("disabled") : ""}>${busy === "restore" ? "還原中…" : "確認覆蓋並還原"}</button>
        </div>
        ${errorBlock("restore")}
      </form>
    </div>` : ""}`;
}

export function mount(root, ctx) {
  root.addEventListener("click", (event) => {
    if (event.target.closest("[data-setup-cloud]")) { void pullCloud(ctx); return; }
    if (event.target.closest("[data-setup-join-cancel]")) { void cancelJoin(ctx); return; }
    if (event.target.closest("[data-tab-warning-ok]")) {
      backupStatus.dismissTabWarning();
      const card = root.querySelector("[data-tab-warning]");
      if (card) card.remove();
      return;
    }
    const tab = event.target.closest("[data-mode]");
    if (!tab) return;
    mode = tab.getAttribute("data-mode");
    clearError();
    ctx.refresh();
  });

  // 草稿：打一個字記一次（背景重繪靠它）；change 再補一次（自動填入有時只發 change）
  const recordDraft = (event) => {
    const target = event.target;
    const key = target && target.getAttribute ? target.getAttribute("data-setup-draft") : "";
    if (key && Object.prototype.hasOwnProperty.call(drafts, key)) drafts[key] = String(target.value ?? "");
  };
  root.addEventListener("input", recordDraft);
  root.addEventListener("change", recordDraft);

  // 送出出錯後的那一次重繪：捲到錯誤（只捲一次，背景重繪不捲）
  if (scrollToError) {
    scrollToError = false;
    const node = root.querySelector("[data-setup-error]");
    if (node && typeof node.scrollIntoView === "function") {
      try { node.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) { node.scrollIntoView(); }
    }
  }

  root.addEventListener("change", (event) => {
    const input = event.target.closest("[data-backup-file]");
    if (!input || !input.files || !input.files[0]) return;
    void inspectFile(input.files[0], ctx);
  });

  root.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-form]");
    if (!form) return;
    event.preventDefault();
    if (form.getAttribute("data-form") === "create") void createLedger(form, ctx);
    else if (form.getAttribute("data-form") === "join") void joinLedger(form, ctx);
    else if (form.getAttribute("data-form") === "join-pin") void joinWithPin(form, ctx);
    else void restoreLedger(form, ctx);
  });
}

// 這台裝置已經有操作碼、第一次使用頁卻打了另一組（作者 iPhone 回報）：說清楚要打原本那一組，並指出資料可能還在
export const EXISTING_PIN_TEXT = "這台裝置之前設定過家長操作碼，請輸入原本那組。";
// v18：只剩「帳本鍵還在、讀不出來」（出路畫面另建）才會要舊碼。不指向「從備份還原」：還原不會換操作碼，
// 還原完舊碼原封不動，走不通；也不承諾其他出路
export const EXISTING_PIN_HINT = "這台裝置原本就有一份帳本和家長操作碼，請輸入原本那組。";
export const SAVINGS_RATE_REQUIRED_TEXT = "請輸入預先儲蓄比例（0% 到 100%，以 5% 為單位）";
// v18（驗收 45bce23）：有操作碼、但 localStorage 完全沒有帳本鍵（不是讀不出來，是不存在）——
// 多半是帳本被清掉、操作碼卻留著，家長也忘了舊碼。這時候建立或還原直接用這次輸入的那組取代，不驗舊碼
export const REPLACE_PIN_TEXT = "這台裝置以前設過家長操作碼，但沒有帳本，這次輸入的會成為新的操作碼。";

function readPin(form, prefix) {
  const value = String(form.elements[`${prefix}Pin`].value || "").trim();
  const again = String(form.elements[`${prefix}PinAgain`].value || "").trim();
  // 欄位裡有數字以外的字：多半是手機自動填入了一串密碼（欄位遮著字，家長看不出來）
  if (/\D/.test(value)) throw new Error("家長操作碼只能用 4 到 8 位數字；如果手機自動填入了一串密碼，請清掉後自己打數字");
  if (!/^\d{4,8}$/.test(value)) throw new Error("家長操作碼請使用 4 到 8 位數字");
  if (value !== again) throw new Error("兩次輸入的家長操作碼不一樣");
  return value;
}

// 原地停用送出鈕（不整頁重繪）：驗證還沒過完之前不要先畫成忙碌狀態
function markBusy(form, label) {
  const button = form.querySelector(".form-actions button");
  if (button) { button.disabled = true; button.textContent = label; }
}

async function createLedger(form, ctx) {
  if (busy) return;
  captureDrafts(form);
  clearError();
  // 帳本讀不出來後另建時，這台裝置早就有操作碼了：驗原本那一組，不重設（pin.setup 會擋「已經設定」）
  // v18：有操作碼但完全沒有帳本鍵（"replace"）：不驗舊碼，帳本建好之後清掉舊的、設成這次輸入的
  const how = pinMode();
  const firstPin = how !== "existing";
  let asserting = false;
  try {
    const familyName = String(form.elements.familyName.value || "").trim().slice(0, 30);
    if (familyName.length < 2) throw new Error("請輸入家庭名稱");
    const kidNames = Array.from(form.querySelectorAll('input[name="kid"]'))
      .map((input) => String(input.value || "").trim())
      .filter(Boolean);
    if (!kidNames.length) throw new Error("至少要填一位小朋友的名字");
    // v18（驗收 45bce23）：Number("") 是 0——欄位清空（或 type=number 打了數字以外的字，value 也是空字串）
    // 以前會默默變成 0%；空白或不是數字一律擋下來請家長填
    const rateText = String(form.elements.savingsRate.value ?? "").trim();
    if (!rateText || !Number.isFinite(Number(rateText))) throw new Error(SAVINGS_RATE_REQUIRED_TEXT);
    const savingsRate = Math.round(Number(rateText));
    if (!Number.isFinite(savingsRate) || savingsRate < 0 || savingsRate > 100 || savingsRate % 5 !== 0) {
      throw new Error("預先儲蓄比例請以 5% 為單位，設定在 0% 到 100% 之間");
    }
    const parentPin = readPin(form, "create");

    busy = "create";
    markBusy(form, "建立中…");
    const next = freshState({ familyName, kidNames, savingsRate });
    if (!firstPin) {
      asserting = true;
      await pin.assert(parentPin);
      asserting = false;
    }
    // 批 2 A：雲端設定還在的話，換上新帳本之前先凍結——下一次同步一定先讀雲端、出「要用哪一份」，不會自動覆蓋
    gist.freezeForLedgerSwap();
    // 讀不出來的那份會在 replaceState 裡先留存，留存不了就丟錯、不另建
    await store.replaceState(next, "建立新帳本");
    // 批 1 驗收 #3：新的操作碼等帳本真的換好了才設——以前先設，換帳本失敗時操作碼已經變了、帳本卻沒建
    if (how === "replace") pin.clearForNewLedger();
    if (firstPin) await pin.setup(parentPin);
    busy = "";
    drafts = { ...EMPTY_DRAFTS };
    showStatus(`${familyName}的帳本建好了，開始記第一筆吧`, "success");
    location.hash = "#/";
  } catch (caught) {
    busy = "";
    const message = caught instanceof Error && caught.message ? caught.message : "建立失敗";
    // 「嘗試次數過多」照原本的話講，不蓋掉
    if (asserting && (message === "家長操作碼不正確" || message === "請輸入家長操作碼")) {
      error = EXISTING_PIN_TEXT;
      errorHint = EXISTING_PIN_HINT;
    } else {
      error = message;
    }
    errorAt = "create";
    scrollToError = true;
    ctx.refresh();
  }
}

// 批 2 A：沿用家長區同一套「從雲端拿回」（gist.pullFromCloud）——第一按只讀、武裝 5 秒，600ms 內的第二按不算；
// 第二按換之前先存「還原前」，存不進去就取消。換好之後雲端版本戳跟著拿回來的那份，照常自動同步。
async function pullCloud(ctx) {
  if (busy) return;
  const first = gist.armState("pull") === "idle";
  clearError();
  if (first) { busy = "cloud"; ctx.refresh(); }
  let result = null;
  try { result = await gist.pullFromCloud(); } catch (caught) { error = caught && caught.message ? caught.message : "讀取失敗"; }
  if (first) busy = "";
  if (result && result.tooSoon) return;
  if (result && result.applied) {
    cloudNote = "";
    clearPinDrafts();
    location.hash = "#/";
    return;
  }
  // 讀不到、雲端沒有、不見了：pullFromCloud 自己會跳提示，這裡不再重複寫一次
  cloudNote = result && result.armed ? `雲端那份有 ${result.activities} 筆紀錄；5 秒內再按一次就會換成雲端那份` : "";
  ctx.refresh();
}

async function inspectFile(file, ctx) {
  busy = "inspect";
  clearError();
  summary = null;
  parsed = null;
  ctx.refresh();
  try {
    const text = await file.text();
    const content = JSON.parse(text);
    summary = backup.inspect(content);
    parsed = content;
  } catch (caught) {
    summary = null;
    parsed = null;
    error = caught instanceof Error && caught.message ? caught.message : "無法讀取備份檔";
  }
  busy = "";
  ctx.refresh();
}

async function restoreLedger(form, ctx) {
  if (busy || !parsed) return;
  captureDrafts(form);
  clearError();
  try {
    // v18："replace"（有操作碼、沒有帳本鍵）也要家長設一組新的，還原成功後取代舊的
    const how = pinMode();
    const parentPin = how !== "existing" ? readPin(form, "restore") : "";
    // 驗證過了才畫成忙碌狀態（這次重繪也會停用選檔欄）；欄位值在草稿裡，重繪不會清掉
    busy = "restore";
    ctx.refresh();
    // 批 2 A：同上，雲端設定還在就先凍結，還原上來的這份不會被自動傳上去蓋掉雲端那份
    gist.freezeForLedgerSwap();
    // backup.restore 內部已經 setState 並存檔。
    await backup.restore(parsed);
    // 批 1 驗收 #3：還原真的成功了才設操作碼，不先設
    if (parentPin && how === "replace") pin.clearForNewLedger();
    if (parentPin) await pin.setup(parentPin);
    busy = "";
    summary = null;
    parsed = null;
    drafts = { ...EMPTY_DRAFTS };
    showStatus("備份已經還原到這台裝置", "success");
    location.hash = "#/";
  } catch (caught) {
    busy = "";
    error = caught instanceof Error && caught.message ? caught.message : "還原失敗";
    errorAt = "restore";
    scrollToError = true;
    ctx.refresh();
  }
}
