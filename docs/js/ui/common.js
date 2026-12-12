// 小小理財島 PWA：共用 UI 元件。
// 這裡的每一支都只做「產生 HTML 字串」或「操作 #toast-root／#modal-root」，不碰業務規則。
// 結構與文案照原專案 app/primary-nav.tsx、status-toast.tsx、info-tip.tsx、profile-avatar.tsx、
// money-state-cache.tsx（MoneyStateGate）；modal 的 inert／focus／Esc 行為照 ../stamps/index.html 1984–2076 行。

import { html, raw, esc, classNames, formatDateTime, errorMessage, taipeiMonth } from "../util.js";
import * as pin from "../pin.js";
import { icon as svgIcon } from "./icons.js";   // v40：功能圖示（SVG）

// ---------- 雲端狀態的橋接 ----------
// common.js 不能 import gist.js（gist → store → db → common 會變成循環相依），
// 所以由 gist.js 在載入時把「現在雲端是什麼狀態」掛進來。沒掛＝沒開雲端備份。
let cloudStatusProvider = null;
export function setCloudStatusProvider(fn) { cloudStatusProvider = fn; }
function cloudStatus() {
  try { return cloudStatusProvider ? cloudStatusProvider() : null; } catch (e) { return null; }
}
// v14：家長區雲端面板現在掛的是哪一張卡（"decide"／"gone"／"stale"／""），同樣由 gist.js 掛進來。
// 只給 backupStatusText 用：「備份不見了」卡掛著時，狀態文字要跟面板講同一句。
let cloudCardProvider = null;
export function setCloudCardProvider(fn) { cloudCardProvider = fn; }
function cloudCard() {
  try { return cloudCardProvider ? cloudCardProvider() : ""; } catch (e) { return ""; }
}
// 稽核批 3 第 3 條：金鑰失效（GitHub 回 401／403）重試幾次都一樣，要直接講該做什麼；
// 網路失敗不外露瀏覽器的英文訊息（Failed to fetch／Load failed）。gist.js 與 db.js 共用這兩句。
export const CLOUD_TOKEN_TEXT = "GitHub 金鑰失效，請重新貼一組";
export const CLOUD_OFFLINE_TEXT = "連不上 GitHub，晚點會再試";
// 403 但其實是流量限制（不是金鑰壞了）：照「稍後重試」那一類處理
export const CLOUD_RATE_TEXT = "GitHub 暫時限制次數，晚點會再試";

// ---------- 雲端記帳的狀態（批 3，design.md 6.1／6.3） ----------
// common.js 不 import cloud.js（理由同上），由 app.js 開機時掛進來。回 null＝沒開雲端記帳；
// 否則 { key, text, held（[data-writes] 要停用）, offline（要顯示「沒有網路，暫時不能記帳」那一行）, tone }
let cloudLedgerProvider = null;
export function setCloudLedgerProvider(fn) { cloudLedgerProvider = fn; }
export function cloudLedgerStatus() {
  try { return cloudLedgerProvider ? cloudLedgerProvider() : null; } catch (e) { return null; }
}
export const CLOUD_OFFLINE_NOTE = "沒有網路，暫時不能記帳";
// 批 4：這一頁是不是雲端記帳模式（畫面文案依模式講對的話；common.js 不 import cloud.js，看 provider 有沒有回東西）
export function isCloudLedger() { return Boolean(cloudLedgerStatus()); }
// 2026-12 孩子裝置驗收：這台是不是孩子裝置（app.js 開機時掛 cloud.isChildDevice；理由同上，不 import cloud.js）。
// 孩子裝置不畫任何指去備份的字（備份在家長裝置做，孩子裝置也進不了家長區）
let childDeviceProvider = null;
export function setChildDeviceProvider(fn) { childDeviceProvider = fn; }
export function isChildDeviceShell() {
  try { return Boolean(childDeviceProvider && childDeviceProvider()); } catch (e) { return false; }
}

// 常駐一行雲端記帳的狀態（沒開雲端記帳就不畫）；狀態變了 app.js 直接改這一行的字，不整頁重繪。
// v30：這一行放進頂端固定色塊（appShell 的 .top-bar）的下層，不再跟著頁面捲動。
// 批 4：app 版本太舊（upgrade_required）時旁邊多一顆「更新」鈕（data-cloud-update，由 app.js 接）。
// 鈕放在 [data-cloud-status] 外面：app.js 換字用 textContent，放裡面會被洗掉
// v32：這一行的右邊放目前選中的孩子（topBarKid）；同樣放在 [data-cloud-status] 外面、當最後一個子元素
function cloudStatusLine(kid = "") {
  const info = cloudLedgerStatus();
  if (!info) return "";
  return html`<div class="cloud-status-bar top-bar-row" data-tone="${info.tone}"><p class="cloud-status" role="status" data-cloud-status data-tone="${info.tone}">${info.text}</p><button type="button" class="btn btn-primary cloud-update-btn" data-cloud-update${info.update ? "" : raw(" hidden")}>更新</button>${kid}</div>`;
}

// v32（作者點名）：頂端色塊那一行的右邊顯示目前選中的孩子（頭像＋名字）。點一下捲回頁面頂端（姓名切換列在那裡），
// 由 app.js 的 document 點擊委派接 [data-top-kid]。沒有選中的孩子就不畫（回空字串）。
// 不帶 data-choose-profile（它不是切換鈕）；頭像不傳名字，照片的 alt 不混進朗讀（aria-label 已經講了名字）
// v33：這一頁頂端沒有姓名切換列（更多、家長區、投資頁）時，點它改成前往首頁頂端（data-top-kid="home"）；
// 有姓名列的三頁（首頁、成長、紀錄）照舊捲回頂端（data-top-kid="top"）。依頁面決定、不看視窗寬度（aria-label 畫的時候就要定）
function topBarKid(profile, hasKidRow = true) {
  if (!profile) return "";
  const name = String(profile.name || "");
  const label = hasKidRow ? `目前是 ${name}，按一下回到上面切換` : `目前是 ${name}，按一下到首頁切換`;
  return html`<button type="button" class="top-kid" data-top-kid="${hasKidRow ? "top" : "home"}" aria-label="${label}" style="--profile-color: ${profile.accent || ""}"><span class="kid-avatar" aria-hidden="true">${profileAvatar(profile.avatar)}</span><span class="top-kid-name">${name}</span></button>`;
}

// 「沒有網路，暫時不能記帳」那一行（首頁記一筆面板、家長區待辦的主要按鈕下面）：先畫成隱藏，applyCloudHold 決定要不要打開
export function cloudOfflineNote() {
  return html`<p class="cloud-offline-note" data-cloud-offline-note hidden>${CLOUD_OFFLINE_NOTE}</p>`;
}

// 沒連上、送出中、雲端說不能記帳時：[data-writes] 全部停用並標 data-cloud-held；放開時只放開自己停用的
// （規則跟 releaseListHold 一樣：處理中的、整排停用期還沒過的都不動）。app.js 每次重繪完、狀態一變都對整份文件再套一次。
// 標記法：會寫帳本的按鈕本身加 data-writes；整張表單只有送出鈕會寫帳本時，表單加 data-writes（裡面不是 type=button 的鈕都算）
export const WRITES_SELECTOR = "button[data-writes], form[data-writes] button:not([type=button])";
export function applyCloudHold(root = document) {
  const info = cloudLedgerStatus();
  const held = Boolean(info && info.held);
  root.querySelectorAll(WRITES_SELECTOR).forEach((element) => {
    if (held) {
      if (element.disabled) return;
      element.disabled = true;
      element.dataset.cloudHeld = "1";
      return;
    }
    if (!element.dataset.cloudHeld) return;
    delete element.dataset.cloudHeld;
    if (element.dataset.busy || element.dataset.listHeld) return;
    element.disabled = false;
  });
  root.querySelectorAll("[data-cloud-offline-note]").forEach((element) => { element.hidden = !(info && info.offline); });
}

// F2（部署前驗收）：頁面自己決定一顆 [data-writes] 要不要停用（金額 0、沒勾確認、已儲存…）時用這支，不要直接寫 .disabled。
// applyCloudHold 分不出「我停用的」跟「我停用之後頁面又自己停用的」：雲端停用期間金額改成 0，頁面把鈕設成停用，
// data-cloud-held 卻還留著，恢復連線時就會把一顆金額 0 的送出鈕打開。這裡先拿掉標記、照頁面的意思設，
// 呼叫端接著 reapplyCloudHold：頁面要可按、雲端還不能寫，才由雲端停用並重新標記；頁面自己停用的不標，恢復時不動它
export function setPageDisabled(element, disabled) {
  if (!element) return;
  delete element.dataset.cloudHeld;
  element.disabled = Boolean(disabled);
}

// 批 4：補 applyCloudHold 的空窗。頁面的 endBusy／settleAfterBusy 會把按鈕還原成按下前的樣子（可按），
// 彈窗開啟（含重繪後補開）時裡面的 [data-writes] 也是新畫的；這兩個時間點狀態若不可寫，要再停用一次。
// 本機模式（provider 沒回東西）什麼都不做，跟以前一模一樣
export function reapplyCloudHold(root = document) {
  if (!cloudLedgerStatus()) return;
  applyCloudHold(root);
}

// ---------- 本機存檔失敗的橋接（批 1 資料安全） ----------
// 同樣的理由（db → common 已經有相依），由 db.js 在載入時把「最近一次存檔失敗的原因」掛進來。
// 有值＝畫面上的改動還沒存進這台裝置：頁首放常駐標記，成功提示一律改講還沒存好。
let saveErrorProvider = null;
let saveHintProvider = null;
export function setSaveErrorProvider(fn, hintFn) { saveErrorProvider = fn; saveHintProvider = typeof hintFn === "function" ? hintFn : null; }
export function saveErrorText() {
  try { return saveErrorProvider ? String(saveErrorProvider() || "") : ""; } catch (e) { return ""; }
}
// 批 1 驗收 #5：存不進去時該叫家長去做什麼。帳本驗證不過時正式備份下載不了，db.js 會改成指向「下載原始內容」。
export function saveErrorHint() {
  try { return (saveHintProvider && String(saveHintProvider() || "")) || "請先到家長區下載備份"; } catch (e) { return "請先到家長區下載備份"; }
}

function saveErrorFlag() {
  const problem = saveErrorText();
  if (!problem) return "";
  // 孩子裝置：不畫「去備份」（指去家長區，孩子裝置進不去）
  if (isChildDeviceShell()) return html`<p class="save-error-flag" role="alert"><span aria-hidden="true">!</span><span>${problem}：剛剛的改動還沒存進這台裝置，關掉 app 就會不見。</span></p>`;
  const rawOnly = saveErrorHint().includes("原始內容");
  return html`<p class="save-error-flag" role="alert"><span aria-hidden="true">!</span><span>${problem}：剛剛的改動還沒存進這台裝置，關掉 app 就會不見。</span><a href="#/parent">${rawOnly ? "去下載原始內容" : "去備份"}</a></p>`;
}

// ---------- v2 的殼（規格 3.1／3.2／3.3） ----------
// appShell({ page, title, ctx, right, body })：四個分頁頁面與家長頁都用它包起來（setup 不用）。
// 同一份 markup，CSS 切換：< 768px 顯示底部 .tabbar、≥ 768px 顯示左側 .sidebar。
//   page  ："home" | "growth" | "history" | "more" | "parent"（parent 時四個分頁都不 active）
//   title ：頁面標題；留空＝把 .page-head 左側換成 profileChips（首頁用法，規格 3.1）
//   left  ：.page-head 左插槽（批 5：投資子頁的「‹ 家長區」）；沒給就不畫，其他頁不受影響
//   right ：.page-head 右插槽（鎖鈕、「已解鎖」小字…），字串或 html`` 都可以
//   body  ：.page-body 的內容
// --kid-accent 照規格第 1 節注入到這一頁的根節點（.app），主題色派生公式在 app.css。
const SHELL_TABS = [
  { id: "home", href: "#/", icon: svgIcon("home"), label: "首頁" },
  { id: "growth", href: "#/growth", icon: svgIcon("sprout"), label: "成長" },
  { id: "history", href: "#/history", icon: svgIcon("notebook"), label: "紀錄" },
  { id: "more", href: "#/more", icon: svgIcon("star"), label: "更多" },
];

//   kids  ：v30 姓名切換列（首頁、成長、紀錄共用同一個元件 kidSwitcher）。給 true 或 { captionOf }：
//           頁首整列換成等寬的姓名按鈕，right（鎖頭）併到同一列最右邊；title 只留給螢幕閱讀器（sr-only）。
//           沒給 kids 但 title 是空字串時照舊畫切換列（舊的首頁用法）。
// v30：頂端擋板與雲端狀態列合成一塊固定在最上方的 .top-bar（見 app.css D 段）；高度由 syncTopBar() 量出來寫進 --top-bar-h。
export function appShell({ page, title, ctx, left, right, body, kids } = {}) {
  const profiles = (ctx && (ctx.profiles || (ctx.state && ctx.state.profiles))) || [];
  const selectedId = ctx && ctx.profile ? ctx.profile.id : null;
  const accent = ctx && ctx.profile ? ctx.profile.accent : "";
  const active = page ? String(page) : "";
  const heading = title == null ? "" : String(title);
  const kidMode = Boolean(kids) || !heading;
  const captionOf = kids && typeof kids.captionOf === "function" ? kids.captionOf : null;
  // v32：雲端模式＝狀態那一行＋右邊的孩子；本機模式有選中的孩子時也畫這一行（左邊空白、右邊孩子），高度跟雲端模式一樣。
  // has-status 只在雲端模式；has-row＝有這一行（兩種模式都可能有）
  const kid = topBarKid(ctx && ctx.profile, kidMode);
  const status = cloudStatusLine(kid);
  const row = status || (kid ? html`<div class="top-bar-row">${kid}</div>` : "");
  const barClass = classNames("top-bar", row && "has-row", status && "has-status");
  return html`<div class="app" data-page="${active}" style="${accent ? `--kid-accent: ${accent}` : ""}">
    <div class="${barClass}" data-top-bar>${row}</div>
    <aside class="sidebar">
      <a class="brand" href="#/"><span class="brand-mark" aria-hidden="true">¢</span><b>小小理財島</b><small>先存一點，夢想長大</small></a>
      <nav class="sidenav" aria-label="主要頁面">${SHELL_TABS.map((item) => html`<a class="${item.id === active ? "navitem is-active" : "navitem"}" href="${item.href}"${item.id === active ? raw(' aria-current="page"') : ""}><i aria-hidden="true">${item.icon}</i><span>${item.label}</span></a>`)}</nav>
      ${sidebarKids(profiles, selectedId)}
    </aside>
    <main class="page" data-page="${active}">
      ${saveErrorFlag()}
      ${kidMode ? html`<header class="page-head page-head-kids">
        ${heading ? html`<h1 class="sr-only">${heading}</h1>` : ""}
        ${kidSwitcher(profiles, selectedId, captionOf)}
        ${right ? html`<div class="page-head-right">${raw(String(right))}</div>` : ""}
      </header>` : html`<header class="page-head">
        ${left ? html`<div class="page-head-left">${raw(String(left))}</div>` : ""}
        <h1 class="page-title">${heading}</h1>
        <div class="page-head-right">${right ? raw(String(right)) : ""}</div>
      </header>`}
      <div class="page-body">${body ? raw(String(body)) : ""}</div>
    </main>
    <nav class="tabbar" aria-label="主要頁面">${SHELL_TABS.map((item) => html`<a class="${item.id === active ? "tab is-active" : "tab"}" href="${item.href}"${item.id === active ? raw(' aria-current="page"') : ""}><i aria-hidden="true">${item.icon}</i><span>${item.label}</span></a>`)}</nav>
  </div>`;
}

// ---------- 小元件 helper（規格 4.2 的 class，頁面建造者不用自己記） ----------
// btn({ label, action, kind, block, disabled, busyLabel, attrs })
//   kind："primary" | "secondary" | "ghost" | "danger"（預設 primary）
//   action：寫成 data-action="…"，委派邏輯照舊由頁面模組自己接
//   attrs：需要額外屬性時傳「已經組好的字串」（原樣輸出，呼叫端自己負責跳脫）
export function btn({ label, action, kind = "primary", block, disabled, busyLabel, attrs } = {}) {
  return html`<button type="button" class="${classNames("btn", `btn-${kind}`, block && "btn-block")}"${action ? raw(` data-action="${esc(action)}"`) : ""}${busyLabel ? raw(` data-busy-label="${esc(busyLabel)}"`) : ""}${disabled ? raw(" disabled") : ""}${attrs ? raw(` ${attrs}`) : ""}>${label}</button>`;
}

// field({ label, id, input })：一組 .field + .field-label + 呼叫端自己畫好的輸入元素。
export function field({ label, id, input } = {}) {
  return html`<div class="field">${label ? html`<label class="field-label"${id ? raw(` for="${esc(id)}"`) : ""}>${label}</label>` : ""}${input ? raw(String(input)) : ""}</div>`;
}

// ---------- 情境式解鎖圖示 ----------
// lockIconButton({ href, pinStatus })：規格 1.2／3.3／第 9 節 2b。
// href 有值 → 純連結（首頁用，直接導去 #/parent，不開 modal）；
// 沒有 href → 按鈕，帶 data-action="open-lock"，頁面模組自己接這個委派去呼叫
// createLockModal() 回傳的 open()（dreams／history 用，開情境式解鎖 modal）。
export function lockIconButton({ href, pinStatus } = {}) {
  const unlocked = pinStatus === "unlocked";
  const icon = svgIcon(unlocked ? "unlock" : "lock");   // v40：🔓／🔒 換成 SVG
  if (href) {
    return html`<a class="lock-btn" href="${href}" aria-label="家長區">${icon}</a>`;
  }
  return html`<button
    type="button"
    class="lock-btn"
    data-action="open-lock"
    aria-label="${unlocked ? "家長區（已解鎖）" : "家長區（未解鎖，點一下輸入操作碼）"}"
  >${icon}</button>`;
}

// ---------- 家長操作碼欄位共用的屬性（v16） ----------
// 作者 iPhone 實測：密碼型欄位（尤其標成「新密碼」的 autocomplete）會被 iOS 鑰匙圈當成「設定新密碼」，
// 一直跳「要不要儲存密碼」，還會自動填入英數混合的高強度密碼，4–8 位數字的檢查就過不了。
// 改成一般文字欄＋數字鍵盤，遮字交給 CSS 的 -webkit-text-security（app.css [data-pin-input]）；
// autocomplete 用 "off" 而不是 "one-time-code"：後者會讓 iOS 在鍵盤上方建議簡訊驗證碼，
// 那是純數字、驗得過，一點就會設下一組家長沒選過的操作碼。所有操作碼欄位都用這一份，行為一致。
export const PIN_INPUT_ATTRS = raw('type="text" inputmode="numeric" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" data-pin-input');

// ---------- 情境式解鎖 modal ----------
// createLockModal({ getPinStatus, onUnlocked, parentHref })：規格 1.2（回應手機裁判擋下：
// 新 modal 沒有重繪存活機制）。回傳 { open(), mountCheck(ctx), reset() }，供 dreams.js／history.js
// 各自在自己的模組作用域建一份（狀態彼此獨立，不共用）：
//
//   const lockModal = common.createLockModal({
//     getPinStatus: () => currentCtx.pinStatus,
//     onUnlocked: () => currentCtx.refresh(),
//     parentHref: "#/parent",
//   });
//   // 點 .lock-btn 的地方：lockModal.open();
//   // 自己的 mount(root, ctx) 裡：currentCtx = ctx; lockModal.mountCheck(ctx);
//
// 內部用 module-scope（其實是這個閉包的作用域，效果等同 1.2 節骨架裡的
// lockModalOpen／lockPin／lockError／lockModalKind）記住「該不該開」與「已輸入但還沒送出的值」，
// mount() 觸發的 mountCheck() 檢查「該開卻沒開」就重新叫 openModal 並回填欄位——
// 這是本次新增 modal 的硬性規定，不是這一份特例。
// submit 成功只呼叫 onUnlocked()（頁面模組裡就是 ctx.refresh()），不用另外呼叫 closeModal()：
// ctx.refresh() 會觸發 app.js 的 render()，裡面無條件的 closeModal() 已經涵蓋這一步。
export function createLockModal({ getPinStatus, onUnlocked, parentHref } = {}) {
  let wantOpen = false;   // 是否「應該」開著（不是 DOM 目前開不開）
  let value = "";         // 已輸入但還沒送出的操作碼，重繪後要回填
  let error = "";
  let kind = "";          // "" | "lock"，跟 isModalOpen() 分開判斷，理由同 home.js

  function panelMarkup() {
    const pinStatus = typeof getPinStatus === "function" ? getPinStatus() : "locked";
    const unlocked = pinStatus === "unlocked";
    const heading = pinStatus === "setup" ? "第一次設定家長操作碼" : unlocked ? "家長區已解鎖" : "輸入家長操作碼";
    const hint = pinStatus === "setup"
      ? "使用 4–8 位數字；操作碼不會顯示在孩子頁面。"
      : unlocked
        ? "現在可以使用家長功能。"
        : "解鎖後才能看到家長專屬的編輯與刪除。";
    return html`<div class="${classNames("parent-lock-card lock-modal-card", unlocked && "is-unlocked")}">
      <span class="lock-icon" aria-hidden="true">${unlocked ? "✓" : svgIcon("lock")}</span>
      <div><b id="lock-modal-title">${heading}</b><small>${hint}</small></div>
      ${!unlocked ? html`<form data-lock-form>
        <label class="sr-only" for="lock-modal-pin">家長操作碼</label>
        <input id="lock-modal-pin" ${PIN_INPUT_ATTRS} pattern="[0-9]{4,8}" minlength="4" maxlength="8" value="${value}" placeholder="4–8 位數字" required />
        <button data-busy-label="驗證中…">${pinStatus === "setup" ? "設定並解鎖" : "解鎖"}</button>
      </form>` : ""}
      ${error ? html`<p class="form-error" role="alert">${error}</p>` : ""}
      ${parentHref ? html`<a class="lock-modal-parent-link" href="${parentHref}">前往家長區 →</a>` : ""}
    </div>`;
  }

  function setFieldError(form, message) {
    const existing = form.querySelector(".form-error");
    if (!message) { if (existing) existing.remove(); return; }
    if (existing) { existing.textContent = message; return; }
    const node = document.createElement("p");
    node.className = "form-error";
    node.setAttribute("role", "alert");
    node.textContent = message;
    form.insertAdjacentElement("afterend", node);
  }

  async function submit(form) {
    const pinStatus = typeof getPinStatus === "function" ? getPinStatus() : "locked";
    const button = form.querySelector("button");
    const busyLabel = button && button.dataset.busyLabel;
    const idleLabel = button ? button.textContent : "";
    // v18（驗收 45bce23）：送出時讀欄位現值——瀏覽器自動填入不一定發 input 事件，只靠 value 會送出空字串。
    // 不先濾掉數字以外的字：「第一次設定」時把自動填入的英數密碼濾成剛好 4 碼，會設下一組家長沒選過的操作碼；
    // 原樣交給 pin.setup／pin.assert 擋（兩支都只收 4–8 位數字，assert 擋下的不計錯誤次數）
    const input = form.querySelector("#lock-modal-pin");
    if (input) value = String(input.value ?? "").trim();
    if (button) { button.disabled = true; if (busyLabel) button.textContent = busyLabel; }
    try {
      if (pinStatus === "setup") await pin.setup(value); else await pin.assert(value);
      wantOpen = false;
      value = "";
      error = "";
      setFieldError(form, "");
      if (typeof onUnlocked === "function") onUnlocked();
      // 只呼叫 onUnlocked()：它觸發的 render() 裡的 closeModal() 已經會把這個 modal 收掉，
      // 這裡不用、也不該再手動呼叫 closeModal()（見 1.2 節明文規定）。
    } catch (caught) {
      error = errorMessage(caught, "操作碼不正確");
      setFieldError(form, error);
      if (button && button.isConnected) { button.disabled = false; button.textContent = idleLabel; }
    }
  }

  function openNow() {
    const dialog = openModal(panelMarkup(), {
      labelledBy: "lock-modal-title",
      onClose: (reason) => {
        if (kind !== "lock") return;
        kind = "";
        // 背景重繪（reason === "rerender"）不算使用者關閉：留著 wantOpen，mountCheck 會補開並回填。
        if (reason !== "rerender") wantOpen = false;
      },
    });
    if (!dialog) return;
    kind = "lock";
    dialog.addEventListener("input", (event) => {
      const target = event.target;
      if (!target || !target.matches || !target.matches("#lock-modal-pin")) return;
      // 照舊版 dreams.js：打字過程就只留數字
      const cleaned = target.value.replace(/\D/g, "");
      if (cleaned !== target.value) target.value = cleaned;
      value = cleaned;
    });
    const form = dialog.querySelector("[data-lock-form]");
    if (form) {
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void submit(form);
      });
      const input = form.querySelector("#lock-modal-pin");
      if (input) input.focus();
    }
  }

  return {
    // 點 .icon-lock-btn 時呼叫：標記「該開」並立刻開（除非已經開著）。
    open() {
      wantOpen = true;
      value = "";
      error = "";
      if (kind !== "lock") openNow();
    },
    // 頁面模組自己的 mount(root, ctx) 裡呼叫：重繪後如果「該開卻沒開」，補開並回填欄位值。
    // 接受 ctx 只是配合頁面模組 mount(root, ctx) 的呼叫慣例；實際讀取的 pinStatus／onUnlocked
    // 都是建立時傳進來的 getter/callback（它們自己會讀頁面模組當下最新的 ctx）。
    mountCheck(_ctx) {
      if (wantOpen && kind !== "lock") openNow();
    },
    // 離開情境（例如換小朋友、換頁）時可以呼叫，清空未送出的輸入與錯誤訊息。
    reset() {
      wantOpen = false;
      value = "";
      error = "";
      kind = "";
    },
  };
}

// ---------- 頭像 ----------
// emoji 直接輸出；data:image/、https:// 是照片；舊站的 /api/profile-photo 在單機版沒有照片可拿，改用 🙂。
export function profileAvatar(avatar, name) {
  const value = String(avatar || "");
  if (value.startsWith("data:image/") || value.startsWith("https://")) {
    return html`<img class="profile-avatar-image" src="${value}" alt="${name ? `${name}的照片` : ""}" width="96" height="96" loading="lazy" decoding="async">`;
  }
  if (value.startsWith("/api/profile-photo")) return html`🙂`;
  return html`${value}`;
}

// ---------- InfoTip ----------
// v29：不要放進 <p> 裡——<details> 的開始標籤會讓 HTML 解析器先把 <p> 關掉，「?」就掉到下一行（變成段落外的兄弟）。
// 要跟在一段字後面就用 <div>／<span> 包。
export function infoTip(content, options = {}) {
  const label = options.label || "查看說明";
  const align = options.align === "right" ? "right" : "left";
  // 批 5：❔ 是表情符號，CSS 改不了顏色、在淺底上幾乎看不見；改成一般的「?」字，由 app.css 上主色。
  return html`<details class="info-tip info-tip-${align}"><summary aria-label="${label}" title="${label}"><span aria-hidden="true">?</span></summary><div class="info-tip-popover" role="note">${content}</div></details>`;
}

// 批 5：說明泡泡點外面（或按 Esc）就收起；同一時間只開一個。
document.addEventListener("click", (event) => {
  const target = event.target;
  const inside = target instanceof Element ? target.closest(".info-tip") : null;
  document.querySelectorAll(".info-tip[open]").forEach((tip) => { if (tip !== inside) tip.open = false; });
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  document.querySelectorAll(".info-tip[open]").forEach((tip) => { tip.open = false; });
});

// 驗收 C6：泡泡打開時夾在視窗內（左右各留 8px）。泡泡靠 .info-tip-left／-right 貼著「?」的一邊展開，
// 「?」靠近畫面邊緣時（320／390 寬）會被切掉：量一次實際位置，超出多少就往回推多少。
const TIP_MARGIN = 8;
export function clampInfoTip(tip) {
  const popover = tip && tip.querySelector(".info-tip-popover");
  if (!popover) return;
  popover.style.transform = "";
  popover.style.maxWidth = `${Math.max(0, window.innerWidth - TIP_MARGIN * 2)}px`;
  const rect = popover.getBoundingClientRect();
  let shift = 0;
  if (rect.right > window.innerWidth - TIP_MARGIN) shift = window.innerWidth - TIP_MARGIN - rect.right;
  if (rect.left + shift < TIP_MARGIN) shift = TIP_MARGIN - rect.left;
  if (shift) popover.style.transform = `translateX(${Math.round(shift)}px)`;
}
document.addEventListener("toggle", (event) => {
  const tip = event.target;
  if (!(tip instanceof Element) || !tip.matches(".info-tip") || !tip.open) return;
  clampInfoTip(tip);
}, true);

// ---------- 狀態吐司 ----------
const toneIcons = { success: "✓", waiting: svgIcon("hourglass"), error: "!" };   // v40：⌛ 換成跟等待徽章同一個 SVG 沙漏（✓、! 是文字符號，照舊）
let toastTimer = 0;
let toastAction = null;

function toastRoot() {
  return document.getElementById("toast-root");
}

// showStatus(message, tone, { ms, action, onAction })
// action／onAction 是搬 stamps 的雲端提示（「去看」「更新」）時必要的，原 StatusToast 沒有這一顆。
export function showStatus(message, tone = "success", options = {}) {
  // 批 4：寫入失敗的 catch 幾乎都是「showStatus(錯誤) ＋ 把按下的那顆還原成可按」，兩者先後不一定。
  // 這一輪同步程式跑完（microtask）再照雲端狀態補停用一次，不用一個個 catch 去改；本機模式不做事
  if (tone === "error") queueMicrotask(() => reapplyCloudHold());
  const root = toastRoot();
  if (!root) return;
  const clean = String(message == null ? "" : message).trim();
  if (!clean) return;
  const kind = toneIcons[tone] ? tone : "success";
  toastAction = typeof options.onAction === "function" ? options.onAction : null;
  root.innerHTML = String(html`<div class="toast is-${kind}" role="${kind === "error" ? "alert" : "status"}" aria-live="${kind === "error" ? "assertive" : "polite"}" aria-atomic="true">
    <span class="toast-icon" aria-hidden="true">${toneIcons[kind]}</span>
    <strong>${clean}</strong>
    ${options.action ? html`<button type="button" class="toast-action" data-toast-action>${options.action}</button>` : ""}
    <button type="button" class="toast-close" aria-label="關閉提示" data-toast-close>×</button>
  </div>`);
  placeToast();
  clearTimeout(toastTimer);
  const ms = Number(options.ms) || (kind === "error" ? 7000 : 4500);
  toastTimer = setTimeout(dismissStatus, ms);
}

// 驗收 C5：彈窗開著時吐司的位置。窄螢幕（< 768，彈窗是底部抽屜）交給 app.css 的 html.has-modal .toast；
// 桌機（≥ 768，彈窗置中）改成對齊彈窗面板的左緣與寬度、放在面板上方；面板上方放不下時才貼畫面頂端，
// 這時寬度扣掉右側 64px，不蓋到面板右上角的 ×。visualViewport.offsetTop 補 iOS 鍵盤把可視區往下推的那一段。
const TOAST_GAP = 8;
const TOAST_EDGE = 12;
const CLOSE_ZONE = 64;
function placeToast() {
  const root = toastRoot();
  const toast = root ? root.querySelector(".toast") : null;
  if (!toast) return;
  for (const prop of ["left", "right", "top", "bottom", "width", "maxWidth", "transform"]) toast.style[prop] = "";
  if (!document.documentElement.classList.contains("has-modal") || window.innerWidth < 768) return;
  const panel = document.querySelector("#modal-root .modal");
  if (!panel) return;
  const rect = panel.getBoundingClientRect();
  if (!rect.width) return;
  const viewTop = window.visualViewport ? window.visualViewport.offsetTop || 0 : 0;
  Object.assign(toast.style, { left: `${Math.round(rect.left)}px`, right: "auto", bottom: "auto", width: `${Math.round(rect.width)}px`, maxWidth: "none", transform: "none" });
  const height = toast.getBoundingClientRect().height;
  if (rect.top - viewTop >= height + TOAST_GAP + TOAST_EDGE) {
    toast.style.top = `${Math.round(rect.top - height - TOAST_GAP)}px`;
  } else {
    toast.style.width = `${Math.max(160, Math.round(rect.width - CLOSE_ZONE))}px`;
    toast.style.top = `${Math.round(viewTop + TOAST_EDGE)}px`;
  }
}
window.addEventListener("resize", placeToast);
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", placeToast);
  window.visualViewport.addEventListener("scroll", placeToast);
}

export function dismissStatus() {
  clearTimeout(toastTimer);
  toastAction = null;
  const root = toastRoot();
  if (root) root.innerHTML = "";
}

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("[data-toast-close]")) { dismissStatus(); return; }
  /* 先把 toast 收掉再執行動作：不然動作裡新跳的提示會被這一行立刻關掉 */
  if (target.closest("[data-toast-action]")) {
    const fn = toastAction;
    dismissStatus();
    if (fn) fn();
  }
});

// ---------- Modal ----------
// 收起的面板只是被移除，但開著的時候背景要真的關起來：不設 inert 的話，外接鍵盤 Shift+Tab
// 可以走到被蓋住的按鈕上（stamps 第四輪列為未修的那一條）。#toast-root 在 #app 外面，吐司上的
// 「去看／更新」不會被鎖住。
let modalSession = null;   // { onClose, opener }

function backdropInert(on) {
  for (const id of ["app", "install-hint"]) {
    const el = document.getElementById(id);
    if (el) try { el.inert = !!on; } catch (e) {}
  }
  // 批 5：彈窗開著時吐司改到畫面上方（app.css 的 html.has-modal .toast），不再蓋住彈窗底部的送出鈕
  document.documentElement.classList.toggle("has-modal", !!on);
  placeToast();
}

// ---------- 批 5：彈窗剛關掉時吞掉落在原彈窗區域的點擊 ----------
// 手機上彈窗的送出鈕壓在分頁列正上方：連點兩下時，第一下送出、彈窗關掉，第二下就落到分頁列
// 或底下的按鈕被帶走。關掉的那一刻記下彈窗的位置，400ms 內落在那塊區域的點擊一律吞掉。
// 只吞真的指標點擊（detail > 0）：鍵盤 Enter／空白鍵與程式呼叫的 .click() 不受影響。
// 驗收低-1：以前吞的是「整塊彈窗範圍」，按 × 之後馬上去點遠處的按鈕也會被吞。改成只吞落在
// 「關掉彈窗的那一下」附近（≤ 32px）的點擊；用鍵盤關（Esc、Enter 送出）時完全不吞。
const TAP_GUARD_MS = 400;
const TAP_GUARD_RADIUS = 32;
const TAP_GUARD_FRESH_MS = 5000;   // 關彈窗前最後一次指標操作要夠新，才算「這一下關掉的」
let tapGuard = null;   // { x, y, until }
let lastInput = null;  // { kind: "pointer" | "key", x, y, at }

window.addEventListener("pointerdown", (event) => {
  lastInput = { kind: "pointer", x: event.clientX, y: event.clientY, at: Date.now() };
}, true);
window.addEventListener("keydown", () => {
  lastInput = { kind: "key", x: 0, y: 0, at: Date.now() };
}, true);

function armTapGuard() {
  tapGuard = null;
  const input = lastInput;
  if (!input || input.kind !== "pointer" || Date.now() - input.at > TAP_GUARD_FRESH_MS) return;
  tapGuard = { x: input.x, y: input.y, until: Date.now() + TAP_GUARD_MS };
}

// 給自我測試用：直接判斷某一下點擊會不會被吞
export function tapGuardSwallows(x, y, now = Date.now()) {
  const guard = tapGuard;
  if (!guard || now > guard.until) return false;
  return Math.hypot(x - guard.x, y - guard.y) <= TAP_GUARD_RADIUS;
}

window.addEventListener("click", (event) => {
  const guard = tapGuard;
  if (!guard) return;
  if (Date.now() > guard.until) { tapGuard = null; return; }
  if (!event.detail) return;
  if (!tapGuardSwallows(event.clientX, event.clientY)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);

// ---------- 驗收中-1：會因動作而重排的清單，按下後整份清單停用一下 ----------
// 清單照狀態／金額重排時，連點的第二下會落到滑過來的別張卡上。holdList(selector) 把符合的按鈕
// 全部停用 ms 毫秒（只動原本能按的，放開時也只放開自己停用的）；app.js 每次重繪完呼叫 applyListHolds()，
// 停用期還沒過的話新畫出來的按鈕照樣停用。同一個 selector 再按一次就從頭算。
// 驗收 A1：options.recheck(element) 回傳「這顆現在能不能按」。放開時由頁面重新判斷——例如持股的
// 「記錄今日市值」欄位在停用期間被清空，放開後要維持停用，不能一律恢復可按。
// 驗收 A2：正在處理中的按鈕（markBusy 標過的）放開時跳過，等處理完由 settleAfterBusy 收尾。
const LIST_HOLD_MS = 800;
const listHolds = new Map();   // selector → { until, recheck }
const skippedRelease = new WeakMap();   // 放開時正在處理中而被跳過的按鈕 → 那一排的 recheck

export function holdList(selector, ms = LIST_HOLD_MS, options = {}) {
  const previous = listHolds.get(selector);
  const recheck = typeof options.recheck === "function" ? options.recheck : (previous ? previous.recheck : null);
  listHolds.set(selector, { until: Date.now() + ms, recheck });
  applyListHolds(document);
}

export function listHeld(selector) {
  const hold = listHolds.get(selector);
  return Boolean(hold && hold.until > Date.now());
}

export function applyListHolds(root = document) {
  const now = Date.now();
  for (const [selector, hold] of listHolds) {
    if (hold.until <= now) { listHolds.delete(selector); continue; }
    root.querySelectorAll(selector).forEach((element) => {
      if (element.disabled) return;
      element.disabled = true;
      element.dataset.listHeld = "1";
    });
    setTimeout(() => releaseListHold(selector, hold), hold.until - now);
  }
}

function canEnable(recheck, element) {
  if (typeof recheck !== "function") return true;
  try { return Boolean(recheck(element)); } catch (e) { return false; }
}

function releaseListHold(selector, hold) {
  if (listHolds.get(selector) !== hold) return;   // 中途又按了一次，等新的期限
  listHolds.delete(selector);
  document.querySelectorAll(selector).forEach((element) => {
    if (!element.dataset.listHeld) return;
    if (element.dataset.busy) { skippedRelease.set(element, hold.recheck); return; }   // 處理中：不放開
    delete element.dataset.listHeld;
    element.disabled = !canEnable(hold.recheck, element);
  });
}

function activeHoldOf(element) {
  const now = Date.now();
  for (const [selector, hold] of listHolds) {
    if (hold.until > now && element.matches(selector)) return hold;
  }
  return null;
}

// 驗收 A2：頁面的 startBusy 記原狀態時用這支——帶整排停用標記的按鈕本來是「可按」的，只是被暫時停用。
export function busyBaseline(element) {
  return element.dataset.listHeld ? false : element.disabled;
}

// 處理中標記：releaseListHold 看到就跳過，處理中期間不會被放開而又能按。
export function markBusy(element) {
  if (element) element.dataset.busy = "1";
}

// 處理完（失敗、要還原）時用這支把按鈕還回去：停用期還沒過就維持停用（交給 releaseListHold）；
// 停用期已過、放開時被跳過的，照那一排的 recheck 重新判斷；其餘照記下的原狀態。
export function settleAfterBusy(element, disabled) {
  if (!element) return;
  delete element.dataset.busy;
  if (element.dataset.listHeld) {
    const hold = activeHoldOf(element);
    if (hold) { element.disabled = true; return; }
    const recheck = skippedRelease.get(element);
    skippedRelease.delete(element);
    delete element.dataset.listHeld;
    element.disabled = Boolean(disabled) || !canEnable(recheck, element);
    reapplyCloudHold();
    return;
  }
  element.disabled = Boolean(disabled);
  reapplyCloudHold();   // 批 4：雲端還不能寫的話，還原成可按的這顆要再停用
}

// openModal(htmlString, { labelledBy, onClose, className })
// 回傳 .modal 節點，呼叫端自己綁事件。關閉鈕由這裡畫，內容不用再放一顆。
export function openModal(content, options = {}) {
  const root = document.getElementById("modal-root");
  if (!root) return null;
  // 驗收 C1：彈窗換彈窗（例如紀錄列的「⋯」選單按「刪除」→ 確認框）時，關掉舊彈窗那一下記下的吞點擊要留著：
  // 連點的第二下會落在新彈窗的確定鈕上。只有原本沒有彈窗（含重繪後補開）時才清，點擊照常進得去。
  const swapping = Boolean(modalSession);
  if (swapping) closeModal();
  if (!swapping) tapGuard = null;   // 批 5：新的彈窗蓋上來了（含重繪後補開），點擊要照常進得去
  const opener = document.activeElement;
  root.innerHTML = String(html`<div class="modal-backdrop" role="presentation" data-modal-backdrop>
    <div class="${classNames("modal", options.className)}" role="dialog" aria-modal="true" ${options.labelledBy ? raw(`aria-labelledby="${options.labelledBy}"`) : ""}>
      <button type="button" class="modal-close" data-modal-close aria-label="關閉">×</button>
      ${raw(String(content))}
    </div>
  </div>`);
  modalSession = {
    onClose: typeof options.onClose === "function" ? options.onClose : null,
    opener,
    keepOnRerender: Boolean(options.keepOnRerender),
  };
  backdropInert(true);
  reapplyCloudHold(root);   // 批 4：新畫的彈窗裡的 [data-writes]（含重繪後補開）照目前雲端狀態停用
  const dialog = root.querySelector(".modal");
  /* 焦點帶進對話框，輔助科技才不會還停在被遮住的按鈕上 */
  const first = dialog && (dialog.querySelector("[autofocus]") || dialog.querySelector("input, select, textarea, button:not(.modal-close)"));
  try { (first || dialog).focus({ preventScroll: true }); } catch (e) {}
  return dialog;
}

// closeModal(reason)：reason 會原樣傳給 onClose。app.js 每次整頁重繪前會用 "rerender" 關掉
// 開著的 modal；頁面模組的 onClose 看到 "rerender" 時只清「DOM 目前開著」的旗標，
// 不清「應該開著」的旗標，mount() 才能把 modal 補開並回填輸入（規格 1.2／3.2 的存活機制）。
// 使用者主動關（關閉鈕、背景、Esc）reason 為 undefined，兩個旗標都清。
// 批 5：換頁（上一頁、分頁列、彈窗裡的連結）時 app.js 改用 "navigate"：這是使用者自己離開，
// 各頁的 onClose 只把 "rerender" 當背景重繪，其餘（含 "navigate"）一律當使用者關閉、清掉「該開」旗標，
// 回到原頁不會自己彈回來。確認框遇到 "navigate" 也會關掉並回答「取消」。
// 開的時候帶 keepOnRerender（確認框）的 modal 不跟著背景重繪關掉：它不屬於任何頁面，
// 沒有頁面會把它補開，關掉就等於替使用者按了「取消」。重繪後由 app.js 呼叫 syncModalBackdrop() 把新的 #app 鎖回去。
export function closeModal(reason) {
  if (reason === "rerender" && modalSession && modalSession.keepOnRerender) return;
  const root = document.getElementById("modal-root");
  const session = modalSession;
  modalSession = null;
  if (session && root) armTapGuard();
  if (root) root.innerHTML = "";
  backdropInert(false);
  if (session) {
    const back = session.opener;
    /* 開啟後畫面可能重繪過，原節點已失連：只在還連著的時候把焦點還回去，
       不然焦點會掉到 body */
    if (back && back.isConnected) { try { back.focus({ preventScroll: true }); } catch (e) {} }
    if (session.onClose) session.onClose(reason);
  }
}

export function isModalOpen() { return !!modalSession; }

// 整頁重繪換掉了 #app 節點，留下來的 modal 要把新節點也設成 inert
export function syncModalBackdrop() {
  if (modalSession) backdropInert(true);
}

document.addEventListener("mousedown", (event) => {
  if (!modalSession) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.hasAttribute("data-modal-backdrop")) closeModal();
});

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("[data-modal-close]")) closeModal();
});

/* Esc（外接鍵盤／switch control）也能關 */
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (modalSession) closeModal();
});

/* 保險絲：面板若在關閉前拋例外，inert 可能留著把整個主畫面鎖死——回到前景時沒有 modal 就放行 */
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !modalSession) backdropInert(false);
});

// 用 modal 做的確認框（不用 window.confirm：iOS 的 PWA 會把它畫成瀏覽器對話框，很嚇人）
// 批 5：options.danger＝刪除、撤銷、還原、移除這類收不回來的動作：確認鈕用 .btn-danger、
// 不預設聚焦（焦點落在「取消」），確認鈕文字由呼叫端用 confirmLabel 寫出具體動詞。
// 驗收 C1：確定鈕一打開先停用 600ms（停用樣式），之後才能按——連點的第二下不會直接按到確定。
// 驗收 C2：options.focusCancel＝不是破壞性、但收不回來的動作（例如完成夢想）：不用紅色，焦點同樣落在「取消」；
// options.note＝確認文字下面再補一行說明。
export const CONFIRM_WARMUP_MS = 600;
export function confirmDialog(message, options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const focusCancel = Boolean(options.danger || options.focusCancel);
    const dialog = openModal(html`<h2 id="confirm-dialog-title">${options.title || "請確認"}</h2>
      <p class="confirm-dialog-copy">${message}</p>
      ${options.note ? html`<p class="confirm-dialog-copy confirm-dialog-note">${options.note}</p>` : ""}
      <div class="confirm-dialog-actions">
        <button type="button" class="btn btn-secondary" data-confirm-cancel${focusCancel ? raw(" autofocus") : ""}>${options.cancelLabel || "取消"}</button>
        <button type="button" class="${options.danger ? "btn btn-danger" : "btn btn-primary"}" data-confirm-ok data-confirm-warming disabled>${options.confirmLabel || "確定"}</button>
      </div>`, {
      labelledBy: "confirm-dialog-title",
      className: "confirm-dialog",
      keepOnRerender: true,
      onClose: () => finish(false),
    });
    if (!dialog) { finish(false); return; }
    // 沒有可聚焦的按鈕時（確定鈕還在停用）焦點先放在對話框本身
    if (!focusCancel) { try { dialog.setAttribute("tabindex", "-1"); dialog.focus({ preventScroll: true }); } catch (e) {} }
    const okButton = dialog.querySelector("[data-confirm-ok]");
    setTimeout(() => {
      if (!okButton || !okButton.isConnected || settled) return;
      okButton.disabled = false;
      delete okButton.dataset.confirmWarming;
      // 一般確認框原本預設聚焦確定鈕：使用者還沒動過焦點的話，停用期過了再把焦點交給它
      if (!focusCancel && (document.activeElement === dialog || document.activeElement === document.body)) {
        try { okButton.focus({ preventScroll: true }); } catch (e) {}
      }
    }, CONFIRM_WARMUP_MS);
    // v14：點到停用中的確定鈕，瀏覽器會把焦點移走（危險確認框掉到 body、一般確認框停在對話框本身）；
    // 下一拍把焦點交回「取消」。停用期間焦點因為別的原因掉到 body 或對話框本身，也一樣交回「取消」。
    const cancelButton = dialog.querySelector("[data-confirm-cancel]");
    const refocusCancel = (alsoFromDialog) => {
      setTimeout(() => {
        if (settled || !cancelButton || !cancelButton.isConnected) return;
        const active = document.activeElement;
        if (!active || active === document.body || (alsoFromDialog && active === dialog)) {
          try { cancelButton.focus({ preventScroll: true }); } catch (e) {}
        }
      }, 0);
    };
    dialog.addEventListener("pointerdown", (event) => {
      const target = event.target;
      const ok = target instanceof Element ? target.closest("[data-confirm-ok]") : null;
      if (ok && (ok.disabled || ok.dataset.confirmWarming)) refocusCancel(true);
    });
    // 觸控的相容 mousedown 會晚於 pointerdown：焦點可能先交回取消、又被移到對話框本身，所以「移到對話框本身」也算。
    // 只管確定鈕還在停用的這段時間；停用期過了維持原本行為。
    dialog.addEventListener("focusout", (event) => {
      const warming = okButton && (okButton.disabled || okButton.dataset.confirmWarming);
      if (warming && (!event.relatedTarget || event.relatedTarget === dialog)) refocusCancel(true);
    });
    dialog.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const ok = target.closest("[data-confirm-ok]");
      if (ok) {
        if (ok.disabled || ok.dataset.confirmWarming) return;   // 停用期間的點擊（含冒泡上來的）一律不算
        finish(true); closeModal();
      }
      else if (target.closest("[data-confirm-cancel]")) { finish(false); closeModal(); }
    });
  });
}

// profileChips(profiles, selectedId)：橫排的孩子切換列（規格 4.2 的 .profile-chips／.chip）。
// 每顆按鈕帶 data-choose-profile="<id>"，委派由 app.js 統一接（見 app.js 的「孩子切換」段）。
export function profileChips(profiles, selectedId, captionOf) {
  return html`<div class="profile-chips" aria-label="切換小朋友">${(profiles || []).map((item) => {
    const active = item.id === selectedId;
    const text = typeof captionOf === "function" ? captionOf(item, active) : "";
    return html`<button type="button" class="${active ? "chip is-active" : "chip"}" data-choose-profile="${item.id}" aria-pressed="${active ? "true" : "false"}" aria-label="切換到${item.name}" style="--profile-color: ${item.accent}"><span>${profileAvatar(item.avatar)}</span><b>${item.name}</b>${text ? html`<small>${text}</small>` : ""}</button>`;
  })}</div>`;
}

// v30 kidSwitcher(profiles, selectedId, captionOf)：首頁、成長、紀錄最上面那一列（appShell 的 kids 模式畫它）。
// 三位以內等寬填滿；超過三位（data-many）改成可左右滑、每顆有最小寬度（app.css）。
// 每顆照舊帶 data-choose-profile，委派由 app.js 統一接，選中的孩子在三頁之間一致。
// 說明文字（紀錄頁的「N 筆」）跟名字放在同一個可換行的容器：放不下時自動掉到第二行小字。
export function kidSwitcher(profiles, selectedId, captionOf) {
  const list = profiles || [];
  return html`<div class="kid-switcher" data-kid-switcher data-count="${list.length}"${list.length > 3 ? raw(" data-many") : ""} role="group" aria-label="切換小朋友">${list.map((item) => {
    const active = item.id === selectedId;
    const text = typeof captionOf === "function" ? captionOf(item, active) : "";
    return html`<button type="button" class="${active ? "kid-btn is-active" : "kid-btn"}" data-choose-profile="${item.id}" aria-pressed="${active ? "true" : "false"}" aria-label="切換到${item.name}" style="--profile-color: ${item.accent}"><span class="kid-avatar" aria-hidden="true">${profileAvatar(item.avatar)}</span><span class="kid-text"><b>${item.name}</b>${text ? html`<small>${text}</small>` : ""}</span></button>`;
  })}</div>`;
}

// v30：姓名列可以滑的時候（超過三位），整頁重繪會把捲動位置歸零，選了後面的孩子那顆就跑出畫面。
// app.js 畫完呼叫這支：選中的那顆沒有完整露出來，就只捲這一列（不用 scrollIntoView，免得整頁跟著捲）
export function syncKidSwitcher(root = document) {
  const bar = root.querySelector("[data-kid-switcher]");
  if (!bar || bar.scrollWidth <= bar.clientWidth) return;
  const active = bar.querySelector(".kid-btn.is-active");
  if (!active) return;
  const box = bar.getBoundingClientRect();
  const rect = active.getBoundingClientRect();
  if (rect.left < box.left) bar.scrollLeft += rect.left - box.left;
  else if (rect.right > box.right) bar.scrollLeft += rect.right - box.right;
}

// v30 頂端色塊（.top-bar）的高度：雲端狀態可能換行（離線、卡住的長句），不能寫死。
// 量出整塊的實際高度寫進 <html> 的 --top-bar-h（scroll-padding、.page、sticky 元素都讀它）；
// 每次整頁重繪節點會換掉，app.js 畫完就呼叫一次、重新 observe；沒有 .top-bar（第一次使用、開機畫面）就拿掉、回到 CSS 預設。
let topBarObserver = null;
let observedTopBar = null;
function measureTopBar() {
  const bar = observedTopBar;
  if (!bar || !bar.isConnected) return;
  const height = bar.getBoundingClientRect().height;
  document.documentElement.style.setProperty("--top-bar-h", `${Math.ceil(height * 100) / 100}px`);
}
export function syncTopBar() {
  const bar = document.querySelector("[data-top-bar]");
  if (bar !== observedTopBar) {
    if (topBarObserver && observedTopBar) topBarObserver.unobserve(observedTopBar);
    observedTopBar = bar;
    if (bar && typeof ResizeObserver === "function") {
      if (!topBarObserver) topBarObserver = new ResizeObserver(measureTopBar);
      topBarObserver.observe(bar);
    }
  }
  if (!bar) { document.documentElement.style.removeProperty("--top-bar-h"); return; }
  measureTopBar();
}

// v30：首頁「再存 $N 就能請爸媽協助種樹」與成長頁投資卡片的空狀態共用同一個門檻（只是畫面文字，不是算錢規則）
export const PLANT_THRESHOLD = 1000;

// v30：報酬率的畫面文字（首頁 ETF 那一行與成長頁投資卡片共用）。(市值 − 成本) ÷ 成本，數字都是帳本現成的
// （profile.marketValue／stockCost、holding.marketValue／costBasis），這裡只排字；成本是 0 時回空字串＝不顯示百分比
export function returnRateText(marketValue, cost) {
  const base = Number(cost) || 0;
  if (base <= 0) return "";
  const rate = ((Number(marketValue) || 0) - base) / base * 100;
  return `${rate >= 0 ? "+" : ""}${rate.toFixed(1)}%`;
}

// sidebarKids(profiles, selectedId)：同一組 chip 排成直行，放在側欄底部（規格 3.2／3.3）。
export function sidebarKids(profiles, selectedId) {
  return html`<div class="sidebar-kids" aria-label="切換小朋友">${(profiles || []).map((item) => {
    const active = item.id === selectedId;
    return html`<button type="button" class="${active ? "chip is-active" : "chip"}" data-choose-profile="${item.id}" aria-pressed="${active ? "true" : "false"}" aria-label="切換到${item.name}" style="--profile-color: ${item.accent}"><span>${profileAvatar(item.avatar)}</span><b>${item.name}</b></button>`;
  })}</div>`;
}

// ---------- 資產計算（首頁與成長頁共用；原本在 home.js） ----------
export function totalAssets(profile) {
  return profile.spendingBalance + profile.bankBalance + profile.marketValue;
}


// 規格 1：折線圖整段原樣搬。成長頁（growth.js）會 import 這兩支，首頁自己不畫圖。
export function assetTimeline(profile, activities) {
  const monthly = new Map();
  let running = 0;
  const sorted = activities
    .filter((item) => item.profileId === profile.id)
    .sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.createdAt.localeCompare(b.createdAt));

  for (const item of sorted) {
    running = Math.max(0, running + item.spendDelta + item.bankDelta + item.marketDelta);
    monthly.set(item.entryDate.slice(0, 7), running);
  }

  const currentMonth = taipeiMonth();
  monthly.set(currentMonth, totalAssets(profile));

  const all = Array.from(monthly, ([month, value]) => ({
    month,
    label: `${Number(month.slice(5, 7))}月`,
    value,
  })).sort((a, b) => a.month.localeCompare(b.month));
  if (all.length <= 10) return all;
  const sampled = Array.from({ length: 10 }, (_, index) => all[Math.round(index * (all.length - 1) / 9)]);
  return sampled.filter((item, index) => index === 0 || item.month !== sampled[index - 1].month);
}


// 規格 2.1 第6項：取最近 limit 筆；若當月有一筆 kind==="reward" 的紀錄但不在這 limit 筆裡，
// 把它換進最後一格（原本最後一筆往下讓路，不會整個消失，因為「看全部 →」本來就在）。

// ---------- 開機／錯誤畫面 ----------
let retryHandler = null;

// stateGate(error, onRetry, extra)：error 為空＝載入骨架；有 error＝錯誤卡加「再試一次」。
// extra（html 片段）接在錯誤卡最後：帳本讀不出來時，app.js 用它放三條出路。
export function stateGate(error, onRetry, extra) {
  retryHandler = typeof onRetry === "function" ? onRetry : null;
  return html`<main class="money-state-gate" aria-live="polite">
    <div class="money-state-gate-card">
      <span class="brand-mark" aria-hidden="true">¢</span>
      ${error
        ? html`<h1>暫時讀不到家庭帳本</h1><p>${error}</p>${onRetry ? html`<button type="button" data-state-retry>再試一次</button>` : ""}${extra || ""}`
        : html`<div class="state-skeleton state-skeleton-title"></div>
          <div class="state-skeleton"></div>
          <div class="state-skeleton state-skeleton-short"></div>
          <span class="sr-only">正在讀取家庭帳本</span>`}
    </div>
  </main>`;
}

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (!target.closest("[data-state-retry]")) return;
  const fn = retryHandler;
  if (fn) fn();
});

// ---------- 儲存狀態文案 ----------
// 原本的「等待第一次備份／剛剛已備份／…已備份」在單機版改講「儲存」；
// 開了 Gist 才在後面加雲端狀態。
//
// 批 3 驗收 B：存著的 state.backupHealth 只在「這次存檔本身失敗」時才算數，雲端那一段一律看現在的雲端狀態。
// 理由：db.save 只在存檔那一刻寫 backupHealth；之後換了新金鑰、同步成功、錯誤類型改了都不會再寫，
// 常駐狀態就一直停在舊的「金鑰失效」。本機存檔失敗（序列化失敗、localStorage 寫不進去）的 backupHealth
// 從來不會落進 localStorage 的帳本，而且一定伴隨 db 的 saveError（saveErrorText 非空），下一次存成功才清掉；
// 所以 saveErrorText 是空的時候，帳本裡的 failed 一定是雲端當時留下的舊值，改看現在的雲端狀態。
// （不選「同步成功時寫回 backupHealth」：寫回要走 db.save，而 db.save 會排下一次同步，成功又寫回，會變成每 15 秒打一次 GitHub。）
function localSaveFailed(state) {
  const health = state && state.backupHealth;
  return Boolean(saveErrorText()) && Boolean(health && health.status === "failed" && health.message);
}

// 資料與備份面板上那顆狀態膠囊要不要畫成紅色：跟 backupStatusText 同一套判斷
export function backupHealthFailed(state) {
  const ledger = cloudLedgerStatus();
  if (ledger) return ledger.tone === "error";   // 批 4：雲端記帳模式只看雲端的狀態（本機不存帳本、Gist 暫停）
  if (localSaveFailed(state)) return true;
  const cloud = cloudStatus();
  return cloud === "failed" || cloud === "token" || cloud === "invalid";
}

// 批 4（design.md 6.3）：雲端記帳模式的儲存狀態，跟頁首那一行（cloud.statusInfo）同一個狀態、短一點的說法
export function cloudBackupStatusText(info) {
  if (!info) return "";
  if (info.key === "ready" || info.key === "saved") return "已存到雲端";
  if (info.key === "sending") return "送出中…";
  if (info.key === "connecting") return "正在連上雲端…";
  if (info.key === "offline") return "沒有網路，只能看";
  if (info.key === "waiting") return "還沒收到雲端回應，正在重試";
  return info.text;    // 被移除、已刪除、版本太舊、連線太頻繁：照頁首那一句
}

export function backupStatusText(state) {
  const ledger = cloudLedgerStatus();
  if (ledger) return cloudBackupStatusText(ledger);
  if (localSaveFailed(state)) return state.backupHealth.message;
  const value = state && state.latestBackup ? state.latestBackup.createdAt : "";
  let base;
  if (!value) base = "等待第一次儲存";
  else if (Date.now() - new Date(value).getTime() < 60000) base = "剛剛已儲存";
  else base = `${new Intl.DateTimeFormat("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Taipei" }).format(new Date(value))} 已儲存`;
  const cloud = cloudStatus();
  if (!cloud) return base;
  // v14：「備份不見了」卡掛著（bridgeStatus 回 "failed"）時跟雲端面板講同一句；其他 failed 維持「雲端待同步」
  if (cloud === "failed" && cloudCard() === "gone") return `${base} · 雲端那份備份不見了，自動上傳暫停`;
  if (cloud === "token") return `${base} · ${CLOUD_TOKEN_TEXT}`;
  // 驗收 B4：拍板卡掛著（等家長決定要用雲端還是這台裝置）時照實講，不講「待同步」或「暫停上傳」
  return `${base} · ${cloud === "synced" ? "雲端已同步" : cloud === "invalid" ? "雲端暫停上傳" : cloud === "deciding" ? "等你決定要用哪一份" : "雲端待同步"}`;
}

// savedStatus(state, message)：Gist 開啟且同步失敗時才加後綴。
// 本機存檔失敗時不准講「已經記好」：改成錯誤，跟頁首的常駐標記講同一件事。
export function savedStatus(state, message) {
  const problem = saveErrorText();
  if (problem) return { message: `${problem}：剛剛的改動還沒存進這台裝置，${saveErrorHint()}`, tone: "error" };
  // 批 1 驗收 #5：帳本驗證不過而暫停上傳時，不要一直說「稍後重試」——重試幾次都一樣，要家長先把原始內容帶走
  if (cloudStatus() === "invalid") return { message: `${message}；帳本有地方不對，暫停上傳；請先下載原始內容`, tone: "waiting" };
  if (cloudStatus() === "token") return { message: `${message}；${CLOUD_TOKEN_TEXT}`, tone: "waiting" };
  if (cloudStatus() === "failed") return { message: `${message}；雲端備份稍後重試`, tone: "waiting" };
  return { message, tone: "success" };
}

// 備份檔／快照卡片上的時間，統一走 util 的台北時區格式
export function timestampText(value) {
  try { return formatDateTime(value); } catch (e) { return String(value || ""); }
}
