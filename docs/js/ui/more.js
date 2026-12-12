// 小小理財島 PWA：更多頁（v2 規格 5.4）。
// 四張卡：家庭小專案、我們家的約定、家長區入口、關於。
// 專案的 claim／submit 邏輯（store 呼叫、busy 狀態、錯誤處理、文案）從舊 home.js 原樣搬過來，
// 只換 markup 的 class。

import { html, raw, money, errorMessage } from "../util.js";
import { appShell, showStatus, stateGate, reapplyCloudHold } from "./common.js";
import { reloadIfShellIsOld } from "../build.js";   // v18 跨版守衛：舊殼載到新頁面就整頁重新整理一次
import * as store from "../store.js";
import * as cloud from "../cloud.js";

// 孩子裝置不顯示家長區入口（記帳、核准、設定要在爸媽的裝置上做）。只有雲端已經不認這台、自動改回本機又沒成功（stuck）時，
// 給一個指去處理的入口（app.js 的孩子裝置說明卡上有「改回本機帳本」）
function parentEntry() {
  if (cloud.isChildDevice()) {
    const info = cloud.statusInfo();
    if (!info || !info.stuck) return "";
    return html`<section class="card parent-entry" data-child-stuck-entry>
          <div>
            <b>☁️ 雲端記帳需要處理</b>
            <small>這台已經不能用雲端記帳，要改回只存在這台的帳本</small>
          </div>
          <a class="btn btn-secondary" href="#/parent">處理 →</a>
        </section>`;
  }
  return html`<section class="card parent-entry">
          <div>
            <b>👨‍👩‍👧 家長區</b>
            <small>管理帳本、專案與投資，需要家長操作碼</small>
          </div>
          <a class="btn btn-secondary" href="#/parent">進入 →</a>
        </section>`;
}

// 規格 5.4 第 4 列：版本號寫死一行（sw.js 的 VERSION 讀不到）。
const APP_VERSION = "v2";

// ---------- 頁面暫存（重繪後由 render 讀回） ----------
let projectBusy = "";
let projectError = "";
// 批 5：接下專案後，同一張卡的按鈕會原地變成「我完成了」：連點第二下就直接送出。
// 驗收中-1：專案清單照狀態重排，接下 Y 之後，另一張已接的 Z 的「我完成了」可能滑到手指底下。
// 所以任一顆專案按鈕被按下，整份清單的按鈕都停用 800ms（按下時起算，完成重繪時再從頭算一次）。
const PROJECT_HOLD_MS = 800;
let projectHoldUntil = 0;
let projectHoldTimer = 0;

function projectsHeld() {
  return Boolean(projectBusy) || Date.now() < projectHoldUntil;
}

function holdProjectList() {
  projectHoldUntil = Date.now() + PROJECT_HOLD_MS;
  document.querySelectorAll('#app [data-action="claim-project"], #app [data-action="submit-project"]').forEach((button) => { button.disabled = true; });
  scheduleHoldRelease();
}
let currentCtx = null;
const boundRoots = new WeakSet();

function attr(condition, text) {
  return condition ? raw(text) : "";
}

function savingsRateOf(state) {
  return Math.min(100, Math.max(0, state.savingsRate ?? 30));
}

function projectStatus(status, name) {
  if (status === "claimed") return `${name ?? "小朋友"}進行中`;
  if (status === "waiting") return "等待家長確認";
  if (status === "completed") return "已完成";
  return "可以認領";
}

function rule(number, title, text) {
  return html`<article class="rule"><span>${number}</span><div><h3>${title}</h3><p>${text}</p></div></article>`;
}

// ---------- render ----------
export function render(ctx) {
  if (reloadIfShellIsOld()) return "";
  const state = ctx.state;
  const profile = ctx.profile;
  if (!state || !profile) return stateGate("", () => ctx.refresh());

  const savingsRate = savingsRateOf(state);

  const body = html`
      <div class="grid-2 grid-2-more">
        <section class="card projects" aria-labelledby="projects-title">
          <span class="kicker">偶爾才開放</span>
          <h2 class="card-title" id="projects-title">家庭小專案</h2>
          <p class="projects-note">只有家長事前約定、超出日常責任的完整任務才會出現在這裡。</p>
          <p class="projects-note">完成後才發放，報酬一樣留給未來 ${savingsRate}%</p>
          ${state.projects.length === 0 ? html`<p class="empty">目前沒有開放的小專案</p>` : html`
          <div class="project-list">
            ${state.projects.map((item) => {
              const assigned = state.profiles.find((kid) => kid.id === item.assignedProfileId);
              const isMine = item.assignedProfileId === profile.id;
              return html`
            <article class="project-card status-${item.status}">
              <div class="project-card-top">
                <span class="badge">${projectStatus(item.status, assigned?.name)}</span>
                <strong>${money(item.reward)}</strong>
              </div>
              <h3>${item.title}</h3>
              <p>${item.description}</p>
              ${item.status === "open" ? html`<button type="button" class="btn btn-secondary btn-block"${attr(projectsHeld(), " disabled")} data-action="claim-project" data-id="${item.id}" data-writes>${projectBusy === item.id ? "正在登記…" : `${profile.name}想接這個專案`}</button>` : ""}
              ${item.status === "claimed" && isMine ? html`<button type="button" class="btn btn-secondary btn-block"${attr(projectsHeld(), " disabled")} data-action="submit-project" data-id="${item.id}" data-writes>${projectBusy === item.id ? "正在送出…" : "我完成了，請家長確認"}</button>` : ""}
              ${item.status === "claimed" && !isMine ? html`<small>${assigned?.name}正在進行中</small>` : ""}
              ${item.status === "waiting" ? html`<small class="waiting-note">⌛ 等待家長在家長專區確認</small>` : ""}
              ${item.status === "completed" ? html`<small class="completed-note">✓ 已完成並分配報酬</small>` : ""}
            </article>`;
            })}
          </div>`}
          ${projectError ? html`<p class="form-error project-error">${projectError}</p>` : ""}
        </section>

        <section class="card rules-card" aria-labelledby="rules-title">
          <span class="kicker">我們家的約定</span>
          <h2 id="rules-title">錢是用來練習選擇，<br />不是拿來考試。</h2>
          <p class="rules-lead">記不清楚時，我們一起補帳；花錯一次，也能變成下次更好的選擇。</p>
          <div class="rule-list">
            ${rule("01", "先存再花", `每次收到零用錢，先留下 ${savingsRate}% 給未來。`)}
            ${rule("02", "想要自己買", "飲料、小玩具和非必要文具，用自己的零用錢選擇。")}
            ${rule("03", "需要由爸媽負責", "餐點、衣服、學校用品、書籍與教育需要，由爸媽準備。")}
            ${rule("04", "一起記、一起想", "漏記就一起回想，不會因為忘記記帳而取消零用錢。")}
          </div>
        </section>

        ${parentEntry()}

        <section class="card about">
          <strong>小小理財島 · 讓好習慣慢慢長大</strong>
          <small>著作注記 · 三寶飯</small>
          <small>${APP_VERSION}</small>
        </section>
      </div>`;

  return appShell({ page: "more", title: "更多", ctx, body });
}

// ---------- 專案（邏輯原樣搬自舊 home.js） ----------
async function runProject(ctx, projectAction, projectId, button) {
  // 驗收中-1：已經有一顆在處理或還在停用期，第二下一律不理（不管落在哪一張卡）
  if (projectsHeld()) return;
  projectBusy = projectId;
  projectError = "";
  holdProjectList();
  if (button) {
    button.disabled = true;
    button.textContent = projectAction === "submit" ? "正在送出…" : "正在登記…";
  }
  try {
    await store.updateFamilyProject({ action: projectAction, projectId, profileId: ctx.profile.id });
    // 批 5：先設好停用期再放掉 busy，然後自己重繪一次：提交觸發的那次重繪可能在 busy 還沒放掉時就畫好了，
    // 不補這一次，按鈕會一直停在「正在登記…」。
    projectHoldUntil = Date.now() + PROJECT_HOLD_MS;
    projectBusy = "";
    showStatus(
      projectAction === "submit" ? "已經送給爸媽確認" : "已經接下這個家庭小專案",
      projectAction === "submit" ? "waiting" : "success",
    );
    ctx.refresh();
  } catch (caught) {
    const message = errorMessage(caught, "儲存失敗");
    projectBusy = "";
    projectError = message;
    showStatus(message, "error");
    ctx.refresh();
  }
}

// ---------- mount ----------
export function mount(root, ctx) {
  if (reloadIfShellIsOld()) return;
  currentCtx = ctx;
  if (!ctx.profile) return;
  if (!boundRoots.has(root)) {
    boundRoots.add(root);
    root.addEventListener("click", onRootClick);
  }
  scheduleHoldRelease();
}

// 批 5：停用期到了就把清單的按鈕放開（只動 DOM，不整頁重繪）。
function scheduleHoldRelease() {
  clearTimeout(projectHoldTimer);
  if (!projectHoldUntil) return;
  const left = projectHoldUntil - Date.now();
  const release = () => {
    if (Date.now() < projectHoldUntil) { scheduleHoldRelease(); return; }
    projectHoldUntil = 0;
    if (projectBusy) return;   // 還在處理：處理完的那次重繪會照目前狀態畫
    document.querySelectorAll('#app [data-action="claim-project"], #app [data-action="submit-project"]').forEach((button) => { button.disabled = false; });
    reapplyCloudHold();   // 批 4：停用期到了放開時，雲端還不能寫的話再停用
  };
  if (left <= 0) release(); else projectHoldTimer = setTimeout(release, left);
}

function onRootClick(event) {
  const ctx = currentCtx;
  if (!ctx) return;
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const name = button.dataset.action;
  if (name === "claim-project") void runProject(ctx, "claim", button.dataset.id, button);
  else if (name === "submit-project") void runProject(ctx, "submit", button.dataset.id, button);
}
