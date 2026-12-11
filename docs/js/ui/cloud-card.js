// 小小理財島 PWA：雲端記帳的最小畫面（批 3；完整美化與文案留給批 4）。
//   家長區：一張「雲端記帳」卡片——沒開時：開啟（開通碼、這台的名稱）、用配對碼加入；開著時：狀態、加一台裝置（配對碼）、
//           已加入的裝置（可移除）、停止雲端記帳（這台）、刪除雲端資料（確認兩次）。
//   第一次使用頁：「用配對碼加入」表單由 setup.js 畫，送出時呼叫這裡的 joinFromSetup。
// 規則都在 cloud.js；這裡只管畫面、確認框與操作碼。

import { html, raw } from "../util.js";
import * as cloud from "../cloud.js";
import * as pin from "../pin.js";
import { confirmDialog, showStatus } from "./common.js";

// 模組層級的畫面狀態：雲端推送會整頁重繪，重繪後由 render 讀回
const ui = {
  drafts: { openCode: "", label: "", code: "", joinLabel: "" },
  pair: null,            // { code, expiresAt }
  devices: null,         // null＝還沒讀；[]／[...]
  msg: null,             // { text, tone }
  busy: "",
};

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

export function parentCardMarkup() {
  const on = cloud.isOn();
  return html`<section class="card parent-cloud-card" id="cloud-ledger" data-cloud-root aria-labelledby="cloud-ledger-title">
      <div class="card-head">
        <div><span class="kicker">家裡每台裝置記同一本</span><h2 class="card-title" id="cloud-ledger-title">雲端記帳</h2></div>
      </div>
      ${on ? onMarkup() : offMarkup()}
      ${message()}
    </section>`;
}

function offMarkup() {
  const d = ui.drafts;
  return html`<p>開啟後帳本會放到雲端，雲端看得到內容，才能幫你算錢；沒網路時只能看、不能記；其他裝置用配對碼加入；每台裝置的家長操作碼各自設定。</p>
    <div class="cloud-card-form" data-cloud-open-form>
      <h3>開啟雲端記帳（這台的帳本上傳成為雲端帳本）</h3>
      <label class="field"><span class="field-label">開通碼</span><input class="input" data-cloud-draft="openCode" value="${d.openCode}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="向作者索取"></label>
      <label class="field"><span class="field-label">這台裝置的名稱</span><input class="input" data-cloud-draft="label" value="${d.label}" maxlength="40" placeholder="${defaultLabel()}"></label>
      <div class="form-actions"><button type="button" class="btn btn-primary btn-block" data-cloud="open"${busyAttr()}>${ui.busy === "open" ? "開啟中…" : "開啟雲端記帳"}</button></div>
    </div>
    <div class="cloud-card-form" data-cloud-join-form>
      <h3>加入家人的雲端帳本</h3>
      <label class="field"><span class="field-label">配對碼（6 位數字）</span><input class="input" data-cloud-draft="code" value="${d.code}" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="另一台家長區顯示的 6 位數"></label>
      <label class="field"><span class="field-label">這台裝置的名稱</span><input class="input" data-cloud-draft="joinLabel" value="${d.joinLabel}" maxlength="40" placeholder="${defaultLabel()}"></label>
      <div class="form-actions"><button type="button" class="btn btn-secondary btn-block" data-cloud="join"${busyAttr()}>${ui.busy === "join" ? "加入中…" : "用配對碼加入"}</button></div>
    </div>`;
}

function onMarkup() {
  const info = cloud.statusInfo();
  const pair = ui.pair && Date.parse(ui.pair.expiresAt) > Date.now() ? ui.pair : null;
  const stuck = info && (info.key === "gone" || info.key === "auth") && /還沒改回本機帳本/.test(info.text);
  return html`<p class="cloud-card-status" data-cloud-card-status>${info ? info.text : ""}</p>
    ${stuck ? html`<p class="form-error">雲端已經不能用了。請先到「資料與備份」下載一份備份，再按下面這顆改回本機帳本。</p>
      <div class="form-actions"><button type="button" class="btn btn-primary btn-block" data-cloud="revert"${busyAttr()}>改回本機帳本</button></div>` : ""}
    <div class="cloud-card-form">
      <h3>加一台裝置</h3>
      <p>按下面的鈕拿一組配對碼，10 分鐘內在另一台的家長區（或第一次使用頁）輸入。</p>
      <div class="form-actions"><button type="button" class="btn btn-secondary btn-block" data-cloud="pair"${busyAttr()}>${ui.busy === "pair" ? "拿配對碼中…" : "讓另一台加入"}</button></div>
      ${pair ? html`<p class="cloud-pair-code" data-cloud-pair-code><b>${pair.code}</b><small>${clock(pair.expiresAt)} 前有效，用一次就失效</small></p>` : ""}
    </div>
    <div class="cloud-card-form">
      <h3>已加入的裝置</h3>
      <div class="form-actions"><button type="button" class="btn btn-secondary btn-block" data-cloud="devices"${busyAttr()}>${ui.devices ? "重新整理清單" : "列出已加入的裝置"}</button></div>
      ${ui.devices ? html`<div class="device-list" data-cloud-devices>${ui.devices.length ? ui.devices.map((device) => html`<div class="parent-row" data-cloud-device="${device.deviceId}">
          <div><b>${device.label || "（沒有名稱）"}${device.self ? "（這台）" : ""}</b><small>加入：${String(device.createdAt || "").slice(0, 10)}${device.lastSeenDay ? ` · 最近上線：${device.lastSeenDay}` : ""}</small></div>
          ${device.self ? "" : html`<button type="button" class="btn btn-secondary" data-cloud="remove" data-device-id="${device.deviceId}"${busyAttr()}>移除</button>`}
        </div>`) : html`<p class="empty-history">沒有其他裝置</p>`}</div>` : ""}
    </div>
    <div class="cloud-card-form">
      <h3>停止或刪除</h3>
      <p>停止：只有這台改回本機帳本（用最後收到的雲端帳本），其他裝置照常。刪除：所有裝置都不能再用雲端記帳。</p>
      <div class="form-actions">
        <button type="button" class="btn btn-secondary btn-block" data-cloud="stop"${busyAttr()}>停止雲端記帳（這台）</button>
        <button type="button" class="btn btn-danger btn-block" data-cloud="delete"${busyAttr()}>刪除雲端資料</button>
      </div>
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

const mountedRoots = new WeakSet();
export function mountParentCard(root, ctx) {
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
      await pin.assert("");
      ui.pair = await withBusy(root, "pair", () => cloud.createPairCode());
      repaint(root);
      return;
    }
    if (action === "devices") {
      ui.devices = await withBusy(root, "devices", () => cloud.listDevices());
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
      await pin.assert("");
      await withBusy(root, "stop", () => cloud.stopCloud());
      return;
    }
    if (action === "revert") {
      await withBusy(root, "revert", () => cloud.stopCloud({ auto: true }));
      return;
    }
    if (action === "delete") {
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

// 第一次使用頁的「用配對碼加入」：這台還沒設家長操作碼就當場設（9.4 Q6），設好才加入
export async function joinFromSetup({ code, label, parentPin, replacePin }) {
  if (parentPin) {
    if (replacePin) pin.clearForNewLedger();
    if (pin.status() === "setup") await pin.setup(parentPin);
  }
  return cloud.joinWithCode({ code, label: label || defaultLabel() });
}
