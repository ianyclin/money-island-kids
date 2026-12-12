// 小小理財島 PWA：雲端記帳的畫面（批 3 最小版；批 4 照 design.md 第 6 節、9.4 美化與定文案）。
//   家長區一張「雲端記帳」卡片，三種樣子（data-cloud-state）：
//     off   未開啟：說明＋開通碼＋這台名稱＋開啟鈕；另一段「用配對碼加入」（配對碼＋這台名稱＋加入鈕）
//     on    已開啟：狀態、讓另一台加入（6 位數大字配對碼＋倒數）、已加入的裝置（自動讀一次，可重新整理、可移除）、停止（這台）、刪除（確認兩次，文案照 9.4 Q8）
//     stuck 異常：雲端不能用了、自動改回本機也沒成功——說明＋「改回本機帳本」
//   第一次使用頁：「用配對碼加入」表單由 setup.js 畫，送出時呼叫這裡的 claimFromSetup、finishJoinFromSetup（兩步：先知道角色）。
// 規則都在 cloud.js；這裡只管畫面、確認框與操作碼。端對端（cloud-worker/test/e2e）認的 data-cloud／data-cloud-draft／
// data-cloud-pair-code b（只放 6 位數字）／data-cloud-devices／data-cloud-device 都不能改名。

import { html, raw } from "../util.js";
import * as cloud from "../cloud.js";
import * as pin from "../pin.js";
import { appShell, confirmDialog, showStatus } from "./common.js";

// 模組層級的畫面狀態：雲端推送會整頁重繪，重繪後由 render 讀回
const ui = {
  drafts: { openCode: "", label: "", code: "", joinLabel: "" },
  pair: null,            // { code, expiresAt, role }
  pairRole: "",          // 正在拿哪一種角色的配對碼（按鈕上的「拿配對碼中…」）
  pairExpired: false,    // 剛剛那組過期了（倒數到 0）
  devices: null,         // null＝還沒讀；[]／[...]
  devicesTried: false,   // 已經自動讀過一次（讀不到就等家長按「列出」，不每次重繪都打一次）
  devicesSeq: 0,         // 只採用最後一次讀的結果
  msg: null,             // { text, tone }
  busy: "",
};
let countdownTimer = 0;

function defaultLabel() {
  try {
    const ua = navigator.userAgent || "";
    if (/iPhone/.test(ua)) return "iPhone";
    if (/iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "iPad";
    if (/Android/.test(ua)) return "Android";
    if (/Mac/.test(ua)) return "Mac";
    if (/Windows/.test(ua)) return "Windows";
  } catch (e) {}
  return "這台裝置";
}

function clock(iso) {
  try { return new Intl.DateTimeFormat("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Taipei" }).format(new Date(iso)); } catch (e) { return ""; }
}

function message() {
  if (!ui.msg) return html`<p class="cloud-card-msg" role="status" data-cloud-msg></p>`;
  return html`<p class="${ui.msg.tone === "error" ? "form-error" : "cloud-card-msg"}" role="status" data-cloud-msg>${ui.msg.text}</p>`;
}

function busyAttr(name) { return ui.busy ? raw(" disabled") : ""; }

// 卡片現在是哪一種樣子：off／on／stuck
function cardState() {
  if (!cloud.isOn()) return "off";
  const info = cloud.statusInfo();
  return info && info.stuck ? "stuck" : "on";
}

export function parentCardMarkup() {
  const state = cardState();
  const badge = state === "off" ? "未開啟" : state === "stuck" ? "需要處理" : "已開啟";
  return html`<section class="card parent-cloud-card" id="cloud-ledger" data-cloud-root data-cloud-state="${state}" aria-labelledby="cloud-ledger-title">
      <div class="card-head">
        <div><span class="kicker">家裡每台裝置記同一本</span><h2 class="card-title" id="cloud-ledger-title">雲端記帳</h2></div>
        <span class="cloud-card-badge" data-state="${state}">${badge}</span>
      </div>
      ${state === "off" ? offMarkup() : state === "stuck" ? stuckMarkup() : onMarkup()}
      ${message()}
    </section>`;
}

// 雲端只接受 island.sanbaofang.com（與本機開發）的連線；舊網址（GitHub Pages）上指路到新網址，不讓家長按了才失敗。
const CLOUD_HOME = "https://island.sanbaofang.com/";
function cloudAllowedHere() {
  const { origin, hostname } = location;
  return origin === "https://island.sanbaofang.com" || hostname === "localhost" || hostname === "127.0.0.1";
}

function offMarkup() {
  const d = ui.drafts;
  if (!cloudAllowedHere()) {
    return html`<p class="cloud-card-lead">雲端記帳只在新網址提供：<a href="${CLOUD_HOME}">island.sanbaofang.com</a>。</p>
    <p class="cloud-card-help">搬過去的方法：先在這裡的「資料與備份」按「備份到手機」，再到新網址選「從備份還原」，然後在新網址的家長區開啟雲端記帳。新網址加到主畫面後，就用新的那個圖示。</p>`;
  }
  return html`<p class="cloud-card-lead">開啟後，帳本存在雲端：家裡每台裝置記同一本，一台記了，其他台馬上看到。</p>
    <ul class="cloud-card-facts">
      <li>雲端看得到帳本內容，才能幫你算錢</li>
      <li>沒有網路時只能看、不能記</li>
      <li>其他裝置用配對碼加入</li>
      <li>每台裝置的家長操作碼各自設定</li>
    </ul>
    <div class="cloud-card-section" data-cloud-open-form>
      <h3>開啟雲端記帳</h3>
      <p class="cloud-card-help">這台現在的帳本會成為雲端帳本；開啟前會先在這台存一份快照。</p>
      <label class="field"><span class="field-label">開通碼</span><input class="input" data-cloud-draft="openCode" value="${d.openCode}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="向作者索取"></label>
      <label class="field"><span class="field-label">這台裝置的名稱</span><input class="input" data-cloud-draft="label" value="${d.label}" maxlength="40" placeholder="${defaultLabel()}"></label>
      <div class="form-actions"><button type="button" class="btn btn-primary btn-block" data-cloud="open"${busyAttr()}>${ui.busy === "open" ? "開啟中…" : "開啟雲端記帳"}</button></div>
    </div>
    <div class="cloud-card-section" data-cloud-join-form>
      <h3>家人已經開了？用配對碼加入</h3>
      <p class="cloud-card-help">在已經開啟的那台家長區按「讓另一台加入」，會出現 6 位數配對碼。加入後這台改用雲端那一份帳本；這台原本的帳本會留著，停止雲端記帳時另存成快照。</p>
      <label class="field"><span class="field-label">配對碼（6 位數字）</span><input class="input" data-cloud-draft="code" value="${d.code}" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="另一台家長區顯示的 6 位數"></label>
      <label class="field"><span class="field-label">這台裝置的名稱</span><input class="input" data-cloud-draft="joinLabel" value="${d.joinLabel}" maxlength="40" placeholder="${defaultLabel()}"></label>
      <div class="form-actions"><button type="button" class="btn btn-secondary btn-block" data-cloud="join"${busyAttr()}>${ui.busy === "join" ? "加入中…" : "用配對碼加入"}</button></div>
    </div>`;
}

// 配對碼倒數：「還有 9:59」
export function countdownText(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `還有 ${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function statusMarkup(info) {
  return html`<p class="cloud-card-status" role="status" data-cloud-card-status data-tone="${info ? info.tone : "waiting"}">${info ? info.text : ""}</p>`;
}

// 配對碼的兩種角色（先選角色，再出碼）。兩顆鈕都是 data-cloud="pair"，家長裝置那顆放前面（端對端與舊的用法點第一顆＝家長碼）
const PAIR_ROLES = [
  { role: "parent", label: "家長裝置", help: "爸媽的手機：能記帳、核准、進家長區（要設家長操作碼）" },
  { role: "child", label: "孩子裝置", help: "孩子共用的平板：能看、能送出申請，不能記帳" },
];
export const roleName = (role) => (role === "child" ? "孩子裝置" : "家長裝置");

function onMarkup() {
  const info = cloud.statusInfo();
  const pair = ui.pair && Date.parse(ui.pair.expiresAt) > Date.now() ? ui.pair : null;
  return html`${statusMarkup(info)}
    <div class="cloud-card-section" data-cloud-pair-section>
      <h3>讓另一台加入</h3>
      <p class="cloud-card-help">先選要加入的是哪一種裝置，再拿一組 6 位數配對碼，10 分鐘內在另一台的家長區（或第一次使用頁）輸入。用一次就失效。</p>
      ${pair ? html`<div class="cloud-pair-code" data-cloud-pair-code data-cloud-pair-role="${pair.role === "child" ? "child" : "parent"}" aria-label="${roleName(pair.role)}的配對碼 ${pair.code}"><span class="cloud-pair-role">${roleName(pair.role)}的配對碼</span><b>${pair.code}</b><small><span data-cloud-pair-countdown>${countdownText(Date.parse(pair.expiresAt) - Date.now())}</span>（${clock(pair.expiresAt)} 前有效）</small></div>`
        : ui.pairExpired ? html`<p class="cloud-card-help" data-cloud-pair-expired>剛剛那組配對碼過期了，要用再拿一組。</p>` : ""}
      <div class="form-actions cloud-pair-roles">${PAIR_ROLES.map((item) => html`<button type="button" class="btn btn-secondary btn-block cloud-pair-role-btn" data-cloud="pair" data-role="${item.role}"${busyAttr()}><b>${ui.busy === "pair" && ui.pairRole === item.role ? "拿配對碼中…" : item.label}</b><small>${item.help}</small></button>`)}</div>
    </div>
    <div class="cloud-card-section">
      <h3>已加入的裝置</h3>
      ${ui.devices ? html`<div class="device-list" data-cloud-devices>${ui.devices.length ? ui.devices.map((device) => html`<div class="parent-row cloud-device-row" data-cloud-device="${device.deviceId}" data-cloud-device-role="${device.role === "child" ? "child" : "parent"}">
          <div><b>${device.label || "（沒有名稱）"}${device.self ? "（這台）" : ""}</b><small>${roleName(device.role)} · 加入：${String(device.createdAt || "").slice(0, 10)}${device.lastSeenDay ? ` · 最近上線：${device.lastSeenDay}` : html` · <span data-cloud-device-pending>還沒完成加入</span>`}</small></div>
          ${device.self ? "" : html`<button type="button" class="btn btn-secondary" data-cloud="remove" data-device-id="${device.deviceId}"${busyAttr()}>移除</button>`}
        </div>`) : html`<p class="empty-history">沒有其他裝置</p>`}</div>` : html`<p class="cloud-card-help">${ui.busy === "devices" ? "正在讀清單…" : "按下面的鈕列出已經加入的每一台；手機掉了可以在這裡把它移除。"}</p>`}
      <div class="form-actions"><button type="button" class="btn btn-secondary btn-block" data-cloud="devices"${busyAttr()}>${ui.devices ? "重新整理清單" : "列出已加入的裝置"}</button></div>
    </div>
    <div class="cloud-card-section cloud-card-danger">
      <h3>停止或刪除</h3>
      <p class="cloud-card-help"><b>停止</b>：只有這台改回本機帳本（用這台最後收到的雲端帳本），其他裝置照常用雲端記帳。</p>
      <p class="cloud-card-help"><b>刪除</b>：所有裝置都不能再用雲端記帳；Cloudflare 的系統可能還會保留最多 30 天的紀錄，之後才真的消失。</p>
      <div class="form-actions cloud-card-actions">
        <button type="button" class="btn btn-secondary btn-block" data-cloud="stop"${ui.busy || cloud.hasPending() ? raw(" disabled") : ""}>停止雲端記帳（這台）</button>
        <button type="button" class="btn btn-danger btn-block" data-cloud="delete"${busyAttr()}>刪除雲端資料</button>
      </div>
      <p class="cloud-card-help" data-cloud-stop-pending${cloud.hasPending() ? "" : raw(" hidden")}>${STOP_PENDING_TEXT}</p>
    </div>`;
}

// F5：有一筆還在送出中（雲端可能已經記了、ack 還沒回來）時不能停止：停了那一筆會被當成失敗，畫面跟雲端對不上
export const STOP_PENDING_TEXT = "還有一筆正在送出，等它完成再停止";
function syncStopPending(root = document) {
  const pending = cloud.hasPending();
  root.querySelectorAll('[data-cloud="stop"]').forEach((button) => { button.disabled = Boolean(ui.busy) || pending; });
  root.querySelectorAll("[data-cloud-stop-pending]").forEach((node) => { node.hidden = !pending; });
}

// 異常：雲端已經不認這台（被移除）或家庭被刪除了，自動改回本機又沒成功（多半是快照存不進去）
function stuckMarkup() {
  const info = cloud.statusInfo();
  return html`${statusMarkup(info)}
    <div class="cloud-card-section">
      <h3>改回本機帳本</h3>
      <p class="cloud-card-help">雲端記帳在這台已經不能用了。請先按上面「備份」卡片的「備份到手機」存一份，再按這顆：這台會改回只存在這台裝置的帳本，用的是這台最後收到的雲端帳本。</p>
      <div class="form-actions"><button type="button" class="btn btn-primary btn-block" data-cloud="revert"${busyAttr()}>${ui.busy === "revert" ? "改回中…" : "改回本機帳本"}</button></div>
      ${cloud.forceRevertOffered() ? html`<div data-cloud-force-revert>
        <p class="cloud-card-help">快照一直存不進這台（瀏覽器的資料庫可能壞了），所以上面那顆一直不成功。你已經下載了備份檔，可以改按這顆：不存快照，直接改回本機。</p>
        <div class="form-actions"><button type="button" class="btn btn-danger btn-block" data-cloud="force-revert"${busyAttr()}>${ui.busy === "force-revert" ? "改回中…" : "不存快照，直接改回本機"}</button></div>
      </div>` : ""}
    </div>`;
}

function say(root, text, tone = "success") {
  ui.msg = text ? { text, tone } : null;
  const node = root.querySelector("[data-cloud-msg]");
  if (node) { node.textContent = text || ""; node.className = tone === "error" ? "form-error" : "cloud-card-msg"; }
}

function repaint(root) {
  const card = root.querySelector("[data-cloud-root]");
  if (!card) return;
  const holder = document.createElement("div");
  holder.innerHTML = String(parentCardMarkup());
  card.replaceWith(holder.firstElementChild);
}

// 狀態變了（例如雲端說已刪除、自動改回本機又沒成功）卡片的樣子跟著換；只在樣子不同時重畫，狀態那行的字由 app.js 直接改
// （具名匯出：selftest 每段會清掉 cloud 的狀態監聽，要能再掛回去）
export function onCloudStatus() {
  const card = typeof document !== "undefined" ? document.querySelector("[data-cloud-root]") : null;
  if (card && card.dataset.cloudState !== cardState()) repaint(document);
  else if (card) syncStopPending(card);   // F5：送出中／送完，停止鈕跟那行字跟著換（不整張重畫）
}
cloud.onStatus(onCloudStatus);

// 配對碼倒數：整個模組只有一個計時器（頁面重繪會換掉卡片節點，每次都從 document 找）；到 0 就收起配對碼、重畫卡片
function startCountdown() {
  clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    if (!ui.pair) { clearInterval(countdownTimer); countdownTimer = 0; return; }
    const left = Date.parse(ui.pair.expiresAt) - Date.now();
    if (!(left > 0)) {
      clearInterval(countdownTimer);
      countdownTimer = 0;
      ui.pair = null;
      ui.pairExpired = true;
      repaint(document);
      return;
    }
    const node = document.querySelector("[data-cloud-pair-countdown]");
    if (node) node.textContent = countdownText(left);
  }, 1000);
}

// 裝置清單：只採用最後一次讀的結果（自動讀與家長按的可能同時在路上）
async function loadDevices() {
  const seq = ++ui.devicesSeq;
  const list = await cloud.listDevices();
  if (seq === ui.devicesSeq) ui.devices = list;
  return list;
}

const mountedRoots = new WeakSet();
export function mountParentCard(root, ctx) {
  // 已開啟時自動讀一次裝置清單（不擋按鈕；讀不到就安靜地等家長按「列出已加入的裝置」）
  if (cardState() === "on" && ui.devices === null && !ui.devicesTried && root.querySelector("[data-cloud-root]")) {
    ui.devicesTried = true;
    loadDevices().then(() => repaint(document), () => {});
  }
  if (mountedRoots.has(root)) return;
  mountedRoots.add(root);
  root.addEventListener("input", (event) => {
    const key = event.target && event.target.getAttribute ? event.target.getAttribute("data-cloud-draft") : "";
    if (key && key in ui.drafts) ui.drafts[key] = String(event.target.value || "");
  });
  root.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest("[data-cloud]");
    if (!button || !root.contains(button) || ui.busy) return;
    void handle(root, ctx, button.getAttribute("data-cloud"), button);
  });
}

async function withBusy(root, name, work) {
  ui.busy = name;
  repaint(root);
  try { return await work(); }
  finally { ui.busy = ""; repaint(root); }
}

async function handle(root, ctx, action, button) {
  say(root, "");
  try {
    if (action === "open") {
      const ok = await confirmDialog("帳本會放到雲端，雲端看得到內容，才能幫你算錢。沒網路時只能看、不能記。其他裝置用配對碼加入。每台裝置的家長操作碼各自設定。開啟前會先在這台存一份快照。", { title: "開啟雲端記帳", confirmLabel: "開啟" });
      if (!ok) return;
      await pin.assert("");
      await withBusy(root, "open", () => cloud.openCloud({ openCode: ui.drafts.openCode, label: ui.drafts.label || defaultLabel() }));
      return;
    }
    if (action === "join") {
      const ok = await confirmDialog("這台會改用雲端那一份帳本；這台原本的帳本會留著，停止雲端記帳時會另外存成一份快照，之後可以在家長區「還原本機快照」找到。", { title: "加入家人的雲端帳本", confirmLabel: "加入" });
      if (!ok) return;
      await pin.assert("");
      await withBusy(root, "join", () => cloud.joinWithCode({ code: ui.drafts.code, label: ui.drafts.joinLabel || defaultLabel() }));
      return;
    }
    if (action === "pair") {
      const role = button.getAttribute("data-role") === "child" ? "child" : "parent";
      await pin.assert("");
      ui.pairRole = role;
      ui.pair = await withBusy(root, "pair", () => cloud.createPairCode({ role }));
      ui.pairExpired = false;
      repaint(root);
      startCountdown();
      return;
    }
    if (action === "devices") {
      ui.devices = null;     // 先收起舊清單：讀完才畫新的，不會把舊的當成最新的
      await withBusy(root, "devices", () => loadDevices());
      repaint(root);
      return;
    }
    if (action === "remove") {
      const id = button.getAttribute("data-device-id");
      const device = (ui.devices || []).find((item) => item.deviceId === id);
      const ok = await confirmDialog(`要把「${device && device.label ? device.label : "這台裝置"}」移出雲端記帳嗎？那台會立刻斷線，改回只存在那台的帳本。`, { title: "移除裝置", confirmLabel: "移除", danger: true });
      if (!ok) return;
      await pin.assert("");
      await withBusy(root, "remove", () => cloud.removeDevice(id));
      ui.devices = (ui.devices || []).filter((item) => item.deviceId !== id);
      repaint(root);
      say(root, "已經移除那台裝置");
      return;
    }
    if (action === "stop") {
      const info = cloud.statusInfo();
      const offline = info && info.key !== "ready" && info.key !== "saved" ? "現在沒有連上雲端，用的可能不是最新的。" : "";
      const ok = await confirmDialog(`這台會改回只存在這台裝置的帳本，用的是這台最後收到的雲端帳本；其他裝置照常用雲端記帳。${offline}`, { title: "停止雲端記帳", confirmLabel: "停止", danger: true });
      if (!ok) return;
      if (cloud.hasPending()) throw new Error(STOP_PENDING_TEXT);   // F5：確認框開著的時候又送出了一筆
      await pin.assert("");
      await withBusy(root, "stop", () => cloud.stopCloud());
      return;
    }
    if (action === "revert") {
      await withBusy(root, "revert", () => cloud.stopCloud({ auto: true }));
      return;
    }
    if (action === "force-revert") {
      // F7：兩段確認。略過的是 5.3 第 2 步：這台開雲端記帳「之前」那份本機帳本不會另存快照，會被蓋掉
      const first = await confirmDialog("這台會改回只存在這台裝置的帳本，用的是這台最後收到的雲端帳本。快照存不進去，所以這次不另存快照。", { title: "不存快照，直接改回本機", confirmLabel: "繼續", danger: true });
      if (!first) return;
      const second = await confirmDialog("這台開雲端記帳之前如果有自己的本機帳本，那一份會被蓋掉，之後找不回來。確定剛剛下載的備份檔已經存好了嗎？", { title: "再確認一次", confirmLabel: "不存快照，直接改回本機", danger: true });
      if (!second) return;
      await withBusy(root, "force-revert", () => cloud.stopCloud({ auto: true, skipSnapshot: true, notice: cloud.FORCE_REVERT_NOTICE }));
      return;
    }
    if (action === "delete") {
      // 文案照 design.md 9.4 Q8（作者採用的建議文案），後面補一句每台會怎樣
      const first = await confirmDialog("刪除後，所有裝置都不能再用雲端記帳；Cloudflare 的系統可能還會保留最多 30 天的紀錄，之後才真的消失。每台裝置會改回只存在自己的帳本。", { title: "刪除雲端資料", confirmLabel: "繼續", danger: true });
      if (!first) return;
      const second = await confirmDialog("真的要刪除雲端資料嗎？這一步不能復原。", { title: "再確認一次", confirmLabel: "刪除雲端資料", danger: true });
      if (!second) return;
      await pin.assert("");
      await withBusy(root, "delete", () => cloud.deleteCloud());
      return;
    }
  } catch (error) {
    say(root, error && error.message ? error.message : "雲端記帳這次沒有完成", "error");
    showStatus(error && error.message ? error.message : "雲端記帳這次沒有完成", "error");
  }
}

// 孩子裝置打家長區網址（#/parent、#/parent/investments）時 app.js 畫這一頁，不載入家長區的頁面模組：沒有操作碼欄、不能「設定並解鎖」。
// 2026-12 孩子裝置驗收：孩子裝置被移除或家庭被刪除時直接清掉雲端鑰匙、回第一次使用頁（cloud.js leaveAsChild），不會卡住（stuck），
// 所以這一頁不再放「改回本機帳本」那張卡（那張卡叫人先去「備份」卡片備份，孩子裝置沒有那張卡）
export const CHILD_PARENT_TEXT = "這台是孩子裝置。記帳、核准、設定要在爸媽的裝置上做。";
export const childParentPage = {
  render(ctx) {
    const body = html`<section class="card child-device-notice" data-child-device-notice role="note">
        <span class="kicker">孩子裝置</span>
        <p>${CHILD_PARENT_TEXT}</p>
        <a class="btn btn-secondary" href="#/">回首頁</a>
      </section>`;
    return appShell({ page: "parent", title: "家長區", ctx, body });
  },
  mount() {},
};

// 第一次使用頁的「用配對碼加入」分兩步（setup.js）：先送配對碼（claimFromSetup）才知道這台是家長裝置還是孩子裝置。
// 孩子裝置不設家長操作碼、直接加入；家長裝置而且這台還沒有操作碼，就當場設（9.4 Q6），設好才加入（finishJoinFromSetup）
export function claimFromSetup({ code, label }) {
  return cloud.claimCode({ code, label: label || defaultLabel() });
}

// 第二步按「取消」：剛領到的這台在雲端撤銷（2026-12 孩子裝置驗收）
export function cancelJoinFromSetup(claimed) {
  return cloud.cancelClaim(claimed);
}

export async function finishJoinFromSetup(claimed, { parentPin, replacePin } = {}) {
  if (claimed && claimed.role !== "child" && parentPin) {
    if (replacePin) pin.clearForNewLedger();
    if (pin.status() === "setup") await pin.setup(parentPin);
  }
  return cloud.finishJoin(claimed);
}
