// 小小理財島：功能圖示（A 版「扁平色塊」，v40 作者拍板）。內嵌 SVG，自己畫，不用外部圖示庫。
// 畫風對齊主畫面 icon：圓潤、每個圖示兩三個顏色、無外框線。viewBox 32×32。
// 大小：預設跟著字級走（app.css .ico＝1.25em），分頁、錢包、按鈕等另外寫明 px。
// icon(name) 回傳 raw()，可以直接放進 html`` 的插值；iconSvg(name) 回傳字串（要跟文字拼在一起時用）。
// 孩子的動物頭像、小島場景的樹與花、樹種選單的 emoji 不在這裡（那些是內容，不是功能圖示）。
import { raw } from "../util.js";

const SHAPES = {
  // 撲滿：粉紅豬（圓耳朵）＋投幣口上方一枚清楚的金幣（外圈深黃、內圈淺黃、中間一條）
  piggy: `
    <rect x="8.6" y="21" width="3.6" height="6.6" rx="1.8" fill="#de7f9c"/>
    <rect x="19.4" y="21" width="3.6" height="6.6" rx="1.8" fill="#de7f9c"/>
    <path d="M5.4 17.6c-1.9.2-2.7-1.6-1.4-2.4" fill="none" stroke="#de7f9c" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="20.4" cy="10.8" r="3" fill="#de7f9c"/>
    <ellipse cx="15.6" cy="18.4" rx="10.6" ry="8" fill="#f4a8c0"/>
    <rect x="23.6" y="15.2" width="5" height="6.4" rx="2.6" fill="#de7f9c"/>
    <circle cx="25.4" cy="17.6" r=".8" fill="#b9587a"/>
    <circle cx="25.4" cy="19.4" r=".8" fill="#b9587a"/>
    <circle cx="20.8" cy="15.8" r="1.3" fill="#173b36"/>
    <rect x="9.4" y="11.2" width="7.2" height="2" rx="1" fill="#b9587a"/>
    <circle cx="13" cy="5.6" r="5" fill="#e3a93a"/>
    <circle cx="13" cy="5.6" r="3.5" fill="#f6d06a"/>
    <rect x="12.2" y="3.4" width="1.6" height="4.4" rx=".8" fill="#e3a93a"/>`,
  // 爸媽銀行：深粉紅屋頂與台基、中粉紅牆面、三根米白粗柱子（22px 也分得開）、屋頂一枚金幣
  bank: `
    <path d="M16 4 27.4 11.6H4.6z" fill="#d0628a" stroke="#d0628a" stroke-width="2.4" stroke-linejoin="round"/>
    <circle cx="16" cy="8.9" r="2.1" fill="#f4c75d"/>
    <rect x="6" y="13.4" width="20" height="12" rx="1.4" fill="#e48aa8"/>
    <rect x="8" y="15.2" width="4.4" height="9" rx="1.4" fill="#fff4f7"/>
    <rect x="13.8" y="15.2" width="4.4" height="9" rx="1.4" fill="#fff4f7"/>
    <rect x="19.6" y="15.2" width="4.4" height="9" rx="1.4" fill="#fff4f7"/>
    <rect x="4" y="24.6" width="24" height="3.8" rx="1.9" fill="#d0628a"/>`,
  // ETF 小森林：圓圓的綠樹冠＋咖啡色樹幹
  tree: `
    <ellipse cx="16" cy="28.2" rx="8" ry="1.6" fill="#4f9e80" opacity=".35"/>
    <path d="M14.4 18h3.2v8.8a1.6 1.6 0 0 1-3.2 0z" fill="#b07a4f"/>
    <path d="M16 22.6l3.4-3" stroke="#b07a4f" stroke-width="2" stroke-linecap="round"/>
    <circle cx="10.4" cy="15.6" r="6.4" fill="#4f9e80"/>
    <circle cx="21.6" cy="15.6" r="6.4" fill="#4f9e80"/>
    <circle cx="16" cy="11" r="8" fill="#4f9e80"/>
    <ellipse cx="12.6" cy="9.4" rx="3.4" ry="2.2" fill="#86c9ac" transform="rotate(-24 12.6 9.4)"/>`,
  // 嫩芽：兩片葉子（同主畫面 icon 的兩種綠）＋一小堆土
  sprout: `
    <path d="M16 27V14.6" stroke="#3f8a70" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M16 17.4C10.4 18 5 15 4.6 8.6 10.6 7.8 15.6 11 16 17.4z" fill="#8cc084"/>
    <path d="M16 14.4C16.2 8.2 21 3.8 27.6 4.4 27.8 10.8 22.6 14.8 16 14.4z" fill="#5aae9b"/>
    <path d="M6.4 28.4C8 24.4 11.6 22.6 16 22.6s8 1.8 9.6 5.8z" fill="#c99a6b"/>`,
  // 首頁：黃牆、紅磚色屋頂、綠色圓門；煙囪移到屋頂右半段、矮一截、顏色深一階，跟屋脊之間留出空隙
  home: `
    <rect x="22.6" y="7.6" width="2.8" height="6" rx=".8" fill="#c95f48"/>
    <rect x="22" y="6.6" width="4" height="1.9" rx=".95" fill="#c95f48"/>
    <rect x="7" y="13.4" width="18" height="14.6" rx="2.6" fill="#f6cf6a"/>
    <path d="M16 4.6 27.4 14.8H4.6z" fill="#e2765c" stroke="#e2765c" stroke-width="2.6" stroke-linejoin="round"/>
    <path d="M13.4 28v-5.4a2.6 2.6 0 0 1 5.2 0V28z" fill="#5aae9b"/>`,
  // 紀錄：綠色封面的筆記本、深綠書背、米白標籤
  notebook: `
    <rect x="6.4" y="3.6" width="20" height="24.8" rx="3" fill="#5aae9b"/>
    <path d="M9.4 3.6h2.6v24.8H9.4a3 3 0 0 1-3-3V6.6a3 3 0 0 1 3-3z" fill="#3f8a70"/>
    <rect x="14.6" y="8.4" width="8.8" height="6.4" rx="1.6" fill="#fffaf2"/>
    <rect x="16.4" y="10.4" width="5.2" height="1.2" rx=".6" fill="#5aae9b"/>
    <rect x="16.4" y="12.4" width="3.4" height="1.2" rx=".6" fill="#5aae9b"/>`,
  // 更多：一大一小兩顆閃閃星（同主畫面 icon 旁邊的四角星）＋一顆粉紅小圓點
  star: `
    <path d="M13 5.2C13.9 12.4 15.8 14.3 23 15.2 15.8 16.1 13.9 18 13 25.2 12.1 18 10.2 16.1 3 15.2 10.2 14.3 12.1 12.4 13 5.2z" fill="#f2bf4a" stroke="#f2bf4a" stroke-width="1.6" stroke-linejoin="round"/>
    <path d="M23.6 3.6C24 6.6 24.8 7.4 27.8 7.8 24.8 8.2 24 9 23.6 12 23.2 9 22.4 8.2 19.4 7.8 22.4 7.4 23.2 6.6 23.6 3.6z" fill="#e3a93a" stroke="#e3a93a" stroke-width="1.2" stroke-linejoin="round"/>
    <circle cx="24.4" cy="23.6" r="2" fill="#ef9db7"/>`,

  // ---- 留給未來：三個候選，真倉庫用 future-gift（作者挑定前另外兩個也留著，對照頁用） ----
  // 禮物盒：送給未來的自己。淡紫盒子、深紫盒蓋、金色緞帶與蝴蝶結
  "future-gift": `
    <ellipse cx="11.8" cy="8.6" rx="4.4" ry="2.8" fill="#f2bf4a" transform="rotate(28 11.8 8.6)"/>
    <ellipse cx="20.2" cy="8.6" rx="4.4" ry="2.8" fill="#f2bf4a" transform="rotate(-28 20.2 8.6)"/>
    <rect x="7" y="16" width="18" height="12.4" rx="2.2" fill="#b9a1e6"/>
    <rect x="5" y="11.2" width="22" height="5.8" rx="1.8" fill="#9277cf"/>
    <rect x="14.2" y="11.2" width="3.6" height="17.2" fill="#f2bf4a"/>
    <circle cx="16" cy="10.8" r="2.2" fill="#e3a93a"/>`,
  // 日出：未來正要來。半顆太陽從紫色山丘後面升起、五道短光芒
  "future-sunrise": `
    <g stroke="#e3a93a" stroke-width="2.4" stroke-linecap="round">
      <path d="M16 3.6v3.2"/><path d="M6.6 7.8l2.2 2.2"/><path d="M25.4 7.8l-2.2 2.2"/>
      <path d="M2.8 16.6h3"/><path d="M26.2 16.6h3"/>
    </g>
    <path d="M7 21a9 9 0 0 1 18 0z" fill="#f2bf4a"/>
    <path d="M2.6 26.4C6 21.4 10.6 19.6 16 19.6s10 1.8 13.4 6.8v.4a1.6 1.6 0 0 1-1.6 1.6H4.2a1.6 1.6 0 0 1-1.6-1.6z" fill="#9277cf"/>
    <path d="M9.4 24.4c2-1.2 4.2-1.8 6.6-1.8" stroke="#b9a1e6" stroke-width="1.6" stroke-linecap="round" fill="none"/>`,
  // 信封＋小芽：寄給未來、會長大。淡紫信封、深紫封口，開口長出一株小芽
  "future-letter": `
    <path d="M16 15V8.4" stroke="#3f8a70" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M16 10.6C12.4 11 9.4 9.2 9 5.4 12.8 5 15.6 7 16 10.6z" fill="#8cc084"/>
    <path d="M16 9C16.2 5.4 19 3 23 3.4 23 7.2 20 9.4 16 9z" fill="#5aae9b"/>
    <rect x="4.4" y="13" width="23.2" height="15.4" rx="2.6" fill="#b9a1e6"/>
    <path d="M5.4 14.4 16 22.2l10.6-7.8" fill="none" stroke="#9277cf" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`,

  // ---- 成長頁三個分頁、家長區、等待中、鎖頭 ----
  // 資產：三根由低到高的綠色長條＋一支往右上的珊瑚色箭頭
  chart: `
    <rect x="5" y="19" width="5.4" height="9" rx="1.6" fill="#8cc084"/>
    <rect x="13.3" y="14.6" width="5.4" height="13.4" rx="1.6" fill="#5aae9b"/>
    <rect x="21.6" y="10" width="5.4" height="18" rx="1.6" fill="#3f8a70"/>
    <path d="M4.6 14.2 11.6 8.4l4.2 2.6 7-6" fill="none" stroke="#e2765c" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M24.8 3.2 25.6 8.8 20 7.6z" fill="#e2765c" stroke="#e2765c" stroke-width="1.4" stroke-linejoin="round"/>`,
  // 夢想罐（v43 取代 v40 的靶心）：寬肚玻璃罐（淡藍、不收腰，跟沙漏分得開）、深綠蓋子、罐底一堆金幣（上面看得到三枚，高低錯開）、上方一顆粉紅小星星
  jar: `
    <rect x="7.8" y="3.4" width="16.4" height="5" rx="2" fill="#3f8a70"/>
    <rect x="10" y="7.6" width="12" height="3.6" fill="#c3e3ea"/>
    <rect x="4.6" y="10.2" width="22.8" height="18.4" rx="5.6" fill="#c3e3ea"/>
    <rect x="7.4" y="12.8" width="2.2" height="5.6" rx="1.1" fill="#fff"/>
    <path d="M4.6 21.4Q8 18.4 11.6 20.2 15.4 17.6 19.4 20 23.6 18 27.4 21.2V23a5.6 5.6 0 0 1-5.6 5.6H10.2A5.6 5.6 0 0 1 4.6 23z" fill="#f2bf4a"/>
    <circle cx="10" cy="22.6" r="2.4" fill="#d9962c"/>
    <circle cx="10" cy="22.6" r="1.2" fill="#f6d06a"/>
    <circle cx="16.2" cy="25.2" r="2.4" fill="#d9962c"/>
    <circle cx="16.2" cy="25.2" r="1.2" fill="#f6d06a"/>
    <circle cx="22.2" cy="22.4" r="2.4" fill="#d9962c"/>
    <circle cx="22.2" cy="22.4" r="1.2" fill="#f6d06a"/>
    <path d="M17.2 10 18.3 12.8 21.4 13 19.1 15 19.8 18 17.2 16.4 14.6 18 15.3 15 13 13 16.1 12.8z" fill="#ef8fb1" stroke="#ef8fb1" stroke-width="1" stroke-linejoin="round"/>`,
  // 每月回顧（取代 📝）：黃色便條紙＋三條線、斜放一支珊瑚色鉛筆
  memo: `
    <rect x="4.6" y="4.4" width="18.6" height="23.4" rx="2.6" fill="#f6d77a"/>
    <rect x="8" y="10" width="11.4" height="1.8" rx=".9" fill="#d9a93a"/>
    <rect x="8" y="14.6" width="11.4" height="1.8" rx=".9" fill="#d9a93a"/>
    <rect x="8" y="19.2" width="6.8" height="1.8" rx=".9" fill="#d9a93a"/>
    <path d="M25.6 9.6l2.8 2.8-9.6 9.6-3.8 1 1-3.8z" fill="#e2765c" stroke="#e2765c" stroke-width="1" stroke-linejoin="round"/>
    <path d="M15 23l1-3.8 2.8 2.8z" fill="#5d4a3a"/>`,
  // 鎖頭（取代 🔒）：金色鎖身、灰綠鎖環、深色鑰匙孔
  lock: `
    <path d="M10.4 14.4V10.6a5.6 5.6 0 0 1 11.2 0v3.8" fill="none" stroke="#7f9e95" stroke-width="3" stroke-linecap="round"/>
    <rect x="6.4" y="13.6" width="19.2" height="14.4" rx="3.4" fill="#f2bf4a"/>
    <circle cx="16" cy="19.6" r="2.2" fill="#8a6a1f"/>
    <rect x="15" y="20" width="2" height="4.6" rx="1" fill="#8a6a1f"/>`,
  // 已解鎖（取代 🔓）：鎖環往上打開
  unlock: `
    <path d="M10.4 13.4V8.8a5.6 5.6 0 0 1 11.2 0V9" fill="none" stroke="#7f9e95" stroke-width="3" stroke-linecap="round"/>
    <rect x="6.4" y="13.6" width="19.2" height="14.4" rx="3.4" fill="#f2bf4a"/>
    <circle cx="16" cy="19.6" r="2.2" fill="#8a6a1f"/>
    <rect x="15" y="20" width="2" height="4.6" rx="1" fill="#8a6a1f"/>`,
  // 等待中（取代 ⌛）：上下兩條咖啡色橫木、淡藍玻璃、底下一堆金沙
  hourglass: `
    <path d="M9 6.4h14c0 5-3.2 7.6-5.4 9.6 2.2 2 5.4 4.6 5.4 9.6H9c0-5 3.2-7.6 5.4-9.6C12.2 14 9 11.4 9 6.4z" fill="#cfe7ee"/>
    <path d="M10.6 25.6c.4-3 2.6-4.8 5.4-6.2 2.8 1.4 5 3.2 5.4 6.2z" fill="#f2bf4a"/>
    <path d="M12.4 9.4h7.2c-.6 2-2 3.2-3.6 4.4-1.6-1.2-3-2.4-3.6-4.4z" fill="#f2bf4a"/>
    <rect x="6.4" y="3.6" width="19.2" height="3.6" rx="1.8" fill="#b07a4f"/>
    <rect x="6.4" y="24.8" width="19.2" height="3.6" rx="1.8" fill="#b07a4f"/>`,

  // ---- v43：家長區、指南、收成日、兩條首頁提醒 ----
  // 家長區（取代 👨‍👩‍👧）：兩個大人（綠、粉紅）＋前面一個小孩（金黃）的圓頭剪影；不畫房子（分頁列「首頁」已經是房子）
  family: `
    <circle cx="9.6" cy="8.2" r="4.2" fill="#5aae9b"/>
    <path d="M3.4 28.4V20.4a6.2 6.2 0 0 1 12.4 0v8z" fill="#5aae9b"/>
    <circle cx="22.4" cy="8.2" r="4.2" fill="#ef9db7"/>
    <path d="M16.2 28.4V20.4a6.2 6.2 0 0 1 12.4 0v8z" fill="#ef9db7"/>
    <circle cx="16" cy="17.4" r="3.4" fill="#f2bf4a"/>
    <path d="M10.8 28.4v-2.4a5.2 5.2 0 0 1 10.4 0v2.4z" fill="#f2bf4a"/>`,
  // 指南（取代 🧭）：綠色外圈、米白錶面、斜斜的指針（珊瑚色那頭指北、灰綠那頭指南）、金色中心
  compass: `
    <circle cx="16" cy="16" r="12.6" fill="#5aae9b"/>
    <circle cx="16" cy="16" r="9.6" fill="#fffaf2"/>
    <g transform="rotate(40 16 16)">
      <path d="M16 7.4 19.4 16H12.6z" fill="#e2765c" stroke="#e2765c" stroke-width=".8" stroke-linejoin="round"/>
      <path d="M16 24.6 12.6 16H19.4z" fill="#9db8b0" stroke="#9db8b0" stroke-width=".8" stroke-linejoin="round"/>
    </g>
    <circle cx="16" cy="16" r="1.8" fill="#f2bf4a"/>`,
  // 過年投資收成日（取代 🧧）：咖啡色籃子裝著一顆紅果子（帶綠葉）和一枚金幣——從自己的小森林收一點果實、換回撲滿
  harvest: `
    <circle cx="11.4" cy="12.4" r="5" fill="#e2765c"/>
    <path d="M11.6 7.8C11.8 4.8 14 3 17 3.2 16.8 6.2 14.6 8 11.6 7.8z" fill="#5aae9b"/>
    <circle cx="20.8" cy="12.2" r="5.2" fill="#e3a93a"/>
    <circle cx="20.8" cy="12.2" r="3.4" fill="#f6d06a"/>
    <rect x="20" y="10.2" width="1.6" height="4" rx=".8" fill="#e3a93a"/>
    <path d="M5 17.2h22l-2.2 9.2a2.6 2.6 0 0 1-2.5 2H9.7a2.6 2.6 0 0 1-2.5-2z" fill="#c99a6b"/>
    <rect x="3.4" y="14.8" width="25.2" height="4" rx="2" fill="#b07a4f"/>
    <rect x="8.2" y="21.6" width="15.6" height="1.6" rx=".8" fill="#dcb98c"/>`,
  // 零用錢提醒（取代 💰）：三枚疊起來的金幣＋後面一枚立著的；邊用深一點的金色，放在奶黃提醒列上才不會糊掉
  coins: `
    <circle cx="22.4" cy="15.6" r="7" fill="#c98a24"/>
    <circle cx="22.4" cy="15.6" r="4.8" fill="#f6d06a"/>
    <rect x="21.6" y="12.8" width="1.6" height="5.6" rx=".8" fill="#c98a24"/>
    <ellipse cx="11" cy="26.2" rx="7.6" ry="2.6" fill="#c98a24"/>
    <rect x="3.4" y="23.2" width="15.2" height="3" fill="#c98a24"/>
    <ellipse cx="11" cy="23.2" rx="7.6" ry="2.6" fill="#f2bf4a"/>
    <ellipse cx="11" cy="21.6" rx="7.6" ry="2.6" fill="#c98a24"/>
    <rect x="3.4" y="18.6" width="15.2" height="3" fill="#c98a24"/>
    <ellipse cx="11" cy="18.6" rx="7.6" ry="2.6" fill="#f2bf4a"/>
    <ellipse cx="11" cy="17" rx="7.6" ry="2.6" fill="#c98a24"/>
    <rect x="3.4" y="14" width="15.2" height="3" fill="#c98a24"/>
    <ellipse cx="11" cy="14" rx="7.6" ry="2.6" fill="#f2bf4a"/>`,
  // 備份提醒（取代 💾）：實心藍色雲朵＋白色粗箭頭往上（把帳本存上去）；實心，跟「最近紀錄」裡空心的文字 ☁ 分得開
  backup: `
    <circle cx="10.6" cy="16" r="5.6" fill="#6fb1d8"/>
    <circle cx="18.2" cy="12.4" r="7.4" fill="#6fb1d8"/>
    <rect x="3.6" y="16" width="25" height="9" rx="4.5" fill="#6fb1d8"/>
    <path d="M16.2 22.4v-8.6M12.4 17.4l3.8-3.8 3.8 3.8" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>`,
};

// 原始碼裡的換行與縮排拿掉：不然 SVG 會帶一串空白文字節點，按鈕、徽章的 textContent 前面多出空白
for (const name of Object.keys(SHAPES)) SHAPES[name] = SHAPES[name].replace(/\n\s*/g, "");

export function iconSvg(name) {
  const body = SHAPES[name];
  if (!body) return "";
  return `<svg class="ico ico-${name}" viewBox="0 0 32 32" aria-hidden="true" focusable="false">${body}</svg>`;
}

export function icon(name) {
  return raw(iconSvg(name));
}

export const ICON_NAMES = Object.keys(SHAPES);
