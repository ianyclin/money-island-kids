// 小小理財島：首頁小島的植物（自畫 SVG，A 版「扁平色塊」同一家族）。
// 六種植物 × 四個成長階段（0 種子、1 小苗、2 半大、3 長滿），長滿有兩種造型（a、b）。
// 每種造型畫成一個 <symbol>，整頁只放一份（gardenDefs）；每株是 <svg><use href="#gp-…"/></svg>，
// 顏色全部走 CSS 變數（--g1…--p2），由 forestPlan() 依「孩子 id＋格位」算出來寫在每株的 style 上：
// 同一個孩子每次打開長得一樣；錢變多時，已經長好的那幾株不會換樣子。
// 不用外部檔案、不用圖片、不下載任何東西。

// ---------- 顏色 ----------
// g＝主體（樹冠／花朵所在的大色塊），l＝葉與莖，f＝花或點綴，t＝樹幹，p＝種子，s＝土，sh＝影子
const BASE = { s1: "#c99a6b", s2: "#ad7f52", sh: "#1f4f44" };
const PALETTES = {
  tree:      { g1: "#4a9b79", g2: "#337c62", g3: "#8ccdae", l1: "#4a9b79", l2: "#337c62", f1: "#3d8770", t1: "#b07a4f", t2: "#8d5d3b", p1: "#b9824f", p2: "#8a5a35" },
  cherry:    { g1: "#f5aac2", g2: "#e3889f", g3: "#fde0ea", l1: "#8cc08a", l2: "#5f9d68", f1: "#fffafc", f2: "#d9658c", t1: "#9a6450", t2: "#7a4a3a", p1: "#ead2ae", p2: "#c9a77a" },
  pine:      { g1: "#2f8063", g2: "#1f5f4a", g3: "#6db08f", l1: "#2f8063", l2: "#1f5f4a", f1: "#1f5f4a", t1: "#a0704a", t2: "#7f5537", p1: "#b07a4f", p2: "#83552f" },
  sunflower: { g1: "#79b766", g2: "#5a974f", g3: "#a6d38f", l1: "#79b766", l2: "#5a974f", f1: "#f7c948", f2: "#e7a12a", f3: "#8a5a32", f4: "#6a4125", t1: "#62a055", t2: "#4d8645", p1: "#5f5147", p2: "#ece4d6" },
  tulip:     { g1: "#4f9877", g2: "#397d60", g3: "#86c3a2", l1: "#4f9877", l2: "#397d60", f1: "#f293b3", f2: "#d96e94", f3: "#fcc8d9", t1: "#468a62", t2: "#397d60", p1: "#ecd1a7", p2: "#c79f6d" },
  daisy:     { g1: "#7dba6c", g2: "#5e9b53", g3: "#acd99a", l1: "#7dba6c", l2: "#5e9b53", f1: "#ffffff", f2: "#e6d6bb", f3: "#f6c64e", f4: "#e2a33a", t1: "#6aa95c", t2: "#548d4a", p1: "#a88a63", p2: "#7d6446" },
};
// 同一種植物裡可以換的花色（只換 f 系列；葉色另外做明暗微調）
const FLOWER_TINTS = {
  tulip: [
    { f1: "#f293b3", f2: "#d96e94", f3: "#fcc8d9" },   // 粉紅
    { f1: "#f49c86", f2: "#dd7461", f3: "#fdd0c4" },   // 珊瑚
    { f1: "#ec7f93", f2: "#cf5d74", f3: "#f9bfc8" },   // 玫瑰
  ],
  daisy: [
    { f1: "#ffffff", f2: "#e6d6bb" },
    { f1: "#ffffff", f2: "#e6d6bb" },
    { f1: "#fff8fb", f2: "#f0b9cb" },                   // 粉邊雛菊
  ],
  cherry: [
    { g1: "#f5aac2", g2: "#e3889f", g3: "#fde0ea" },
    { g1: "#f7b6cb", g2: "#e693aa", g3: "#fee6ee" },
    { g1: "#f29db8", g2: "#dc7b96", g3: "#fcd8e4" },
  ],
};

export const GARDEN_SPECIES = [
  { value: "tree", label: "綠葉樹" },
  { value: "cherry", label: "櫻花樹" },
  { value: "pine", label: "松樹" },
  { value: "sunflower", label: "向日葵" },
  { value: "tulip", label: "鬱金香" },
  { value: "daisy", label: "小雛菊" },
];

// ---------- 畫圖小工具（viewBox 0 0 64 80，地面在 y=75，植物站在 x=32） ----------
const fill = (v) => `style="fill:var(--${v})"`;
const c = (x, y, r, v) => `<circle cx="${x}" cy="${y}" r="${r}" ${fill(v)}/>`;
const e = (x, y, rx, ry, v, rot = 0) => `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}"${rot ? ` transform="rotate(${rot} ${x} ${y})"` : ""} ${fill(v)}/>`;
const p = (d, v) => `<path d="${d}" ${fill(v)}/>`;
const stroke = (d, v, w) => `<path d="${d}" style="fill:none;stroke:var(--${v});stroke-width:${w};stroke-linecap:round;stroke-linejoin:round"/>`;
const shadow = (rx) => `<ellipse cx="32" cy="75.2" rx="${rx}" ry="${(rx * 0.16 + 1.2).toFixed(1)}" style="fill:var(--sh);opacity:.15"/>`;
const r1 = (n) => Math.round(n * 10) / 10;

// 樹冠：先畫一層陰影色的圓，再畫往上提一點、小一點的亮色圓，底下就留一圈弧形陰影
// fillers＝只畫亮色的內部補丁，把圓與圓之間的縫填平（不然中間會露出深色小三角）
function crown(circles, { lift = 2.6, shrink = 0.5, dark = "g2", light = "g1", fillers = [] } = {}) {
  return circles.map(([x, y, r]) => c(x, y, r, dark)).join("")
    + circles.map(([x, y, r]) => c(x, r1(y - lift), r1(r - shrink), light)).join("")
    + fillers.map(([x, y, r]) => c(x, y, r, light)).join("");
}

// 土堆（種子、小苗用）
function mound(w = 13) {
  const L = 32 - w, R = 32 + w;
  return p(`M${L} 76c${r1(w * .16)}-${r1(w * .42)} ${r1(w * .52)}-${r1(w * .6)} ${w}-${r1(w * .6)}s${r1(w * .84)} ${r1(w * .18)} ${w} ${r1(w * .6)}z`, "s1")
    + p(`M32 ${r1(76 - w * .6)}c${r1(w * .48)} 0 ${r1(w * .84)} ${r1(w * .18)} ${w} ${r1(w * .6)}h-${r1(w * .55)}c0-${r1(w * .3)}-${r1(w * .2)}-${r1(w * .5)}-${r1(w * .45)}-${r1(w * .6)}z`, "s2");
}

// 一片圓葉子（從 (x,y) 長出去，朝 angle 度，長 len）
function leaf(x, y, len, wid, angle, v) {
  return `<path d="M0 0C${r1(len * .3)} -${wid} ${r1(len * .78)} -${wid} ${len} 0C${r1(len * .78)} ${wid} ${r1(len * .3)} ${wid} 0 0z" transform="translate(${x} ${y}) rotate(${angle})" ${fill(v)}/>`;
}

// 花瓣一圈：整圈畫成一條 path（每片是一個用弧線畫的橢圓），比一片一個 <ellipse> 省很多字
function petals(cx, cy, n, dist, rx, ry, v, offset = 0) {
  let d = "";
  for (let i = 0; i < n; i += 1) {
    const a = ((offset + (360 / n) * i) * Math.PI) / 180;
    const ux = Math.sin(a), uy = -Math.cos(a);            // 往外的方向
    const px = cx + ux * dist, py = cy + uy * dist;        // 這片花瓣的中心
    const rot = r1((Math.atan2(uy, ux) * 180) / Math.PI);
    d += `M${r1(px - ux * ry)} ${r1(py - uy * ry)}a${ry} ${rx} ${rot} 1 0 ${r1(2 * ux * ry)} ${r1(2 * uy * ry)}a${ry} ${rx} ${rot} 1 0 ${r1(-2 * ux * ry)} ${r1(-2 * uy * ry)}`;
  }
  return `<path d="${d}" ${fill(v)}/>`;
}

function sunHead(cx, cy, R) {
  return petals(cx, cy, 12, r1(R * .62), r1(R * .2), r1(R * .42), "f2", 15)
    + petals(cx, cy, 12, r1(R * .58), r1(R * .18), r1(R * .38), "f1", 0)
    + c(cx, cy, r1(R * .42), "f4")
    + c(r1(cx - R * .05), r1(cy - R * .06), r1(R * .34), "f3")
    + c(r1(cx - R * .16), r1(cy - R * .16), r1(R * .09), "f1");
}

function daisyHead(cx, cy, R) {
  return petals(cx, cy, 11, r1(R * .55), r1(R * .2), r1(R * .42), "f2", 16)
    + petals(cx, cy, 11, r1(R * .5), r1(R * .19), r1(R * .4), "f1", 0)
    + c(cx, r1(cy + R * .04), r1(R * .3), "f4")
    + c(r1(cx - R * .04), r1(cy - R * .03), r1(R * .25), "f3");
}

// 鬱金香的一朵：後面兩片（深色）＋前面一片（亮色）＋一道亮面
function tulipHead(cx, cy, s) {
  const k = (n) => r1(n * s);
  const back = `M${r1(cx - s)} ${r1(cy - k(.55))}`
    + `C${r1(cx - s)} ${r1(cy + k(.75))} ${r1(cx - k(.45))} ${r1(cy + k(1))} ${cx} ${r1(cy + k(1))}`
    + `S${r1(cx + s)} ${r1(cy + k(.75))} ${r1(cx + s)} ${r1(cy - k(.55))}`
    + `L${r1(cx + k(.62))} ${r1(cy - k(.95))}L${r1(cx + k(.3))} ${r1(cy - k(.45))}`
    + `L${r1(cx - k(.3))} ${r1(cy - k(.45))}L${r1(cx - k(.62))} ${r1(cy - k(.95))}z`;
  const front = `M${r1(cx - k(.62))} ${r1(cy + k(.1))}`
    + `C${r1(cx - k(.62))} ${r1(cy + k(.8))} ${r1(cx + k(.62))} ${r1(cy + k(.8))} ${r1(cx + k(.62))} ${r1(cy + k(.1))}`
    + `C${r1(cx + k(.62))} ${r1(cy - k(.5))} ${r1(cx + k(.2))} ${r1(cy - k(.95))} ${cx} ${r1(cy - k(1.2))}`
    + `C${r1(cx - k(.2))} ${r1(cy - k(.95))} ${r1(cx - k(.62))} ${r1(cy - k(.5))} ${r1(cx - k(.62))} ${r1(cy + k(.1))}z`;
  return `<path d="${back}" style="fill:var(--f2);stroke:var(--f2);stroke-width:1.2;stroke-linejoin:round"/>`
    + p(front, "f1")
    + e(r1(cx - k(.28)), r1(cy - k(.05)), r1(k(.13)), r1(k(.38)), "f3", 12);
}

// 松樹的一層：圓角三角形（左半亮、右半暗）
function pineTier(top, bottom, half) {
  const tri = (x0, x1) => `M32 ${top}L${x1} ${bottom}L${x0} ${bottom}z`;
  const style = (v) => `style="fill:var(--${v});stroke:var(--${v});stroke-width:4;stroke-linejoin:round"`;
  return `<path d="${tri(r1(32 - half), r1(32 + half))}" ${style("g2")}/>`
    + `<path d="M32 ${top}L${r1(32 - half)} ${bottom}L${r1(32 + half * .1)} ${bottom}C${r1(32 + half * .02)} ${r1(bottom - (bottom - top) * .35)} 32.4 ${r1(top + (bottom - top) * .3)} 32 ${top}z" ${style("g1")}/>`
    + stroke(`M${r1(32 - half * .28)} ${r1(top + (bottom - top) * .38)}L${r1(32 - half * .62)} ${r1(bottom - (bottom - top) * .18)}`, "g3", 1.8);
}

// ---------- 六種植物 ----------
// 種子：土堆＋那一種植物自己的種子（一眼看得出是哪一種），冒一點點芽
const SEEDS = {
  tree: () => mound(12) + e(32, 67.6, 3.6, 4.2, "p1") + p("M27.9 66.4c0-3.2 1.8-4.8 4.1-4.8s4.1 1.6 4.1 4.8z", "p2") + stroke("M32 61.6v-1.6", "p2", 1.4) + leaf(32.6, 60.6, 6, 2.6, -40, "l1"),
  cherry: () => mound(12) + c(32, 68, 3.6, "p1") + c(30.8, 66.8, 1.1, "g3") + stroke("M32 64.4c0-2.4.6-3.6 2-4.6", "l2", 1.3) + leaf(33.8, 59.8, 5.6, 2.4, -35, "l1") + c(29.6, 61.2, 1.9, "g1"),
  pine: () => mound(12) + e(32, 67.4, 3.6, 5, "p1") + stroke("M29.4 65.4l2.6 1.6 2.6-1.6M29.4 68.4l2.6 1.6 2.6-1.6", "p2", 1.1) + `<path d="M32 58l3 4.6h-6z" style="fill:var(--g1);stroke:var(--g1);stroke-width:1.6;stroke-linejoin:round"/>`,
  sunflower: () => mound(12) + p("M32 61.2c2.4 2.4 3.2 5.2 3.2 7.6 0 1.8-1.4 2.8-3.2 2.8s-3.2-1-3.2-2.8c0-2.4.8-5.2 3.2-7.6z", "p1") + stroke("M32 63.4v6.6M30.4 66v3.2M33.6 66v3.2", "p2", .9) + leaf(32, 61.4, 5.6, 2.2, -50, "l1") + leaf(32, 61.4, 5, 2, -130, "g3"),
  tulip: () => mound(12) + p("M32 59.6c1 2.2 5 4.4 5 8.2 0 2.6-2.2 3.8-5 3.8s-5-1.2-5-3.8c0-3.8 4-6 5-8.2z", "p1") + stroke("M30 64.6c-.6 1.6-.8 3.2-.4 5M34 64.6c.6 1.6.8 3.2.4 5", "p2", .9) + leaf(32, 60, 5.4, 1.6, -82, "l1"),
  daisy: () => mound(12) + e(28.6, 69.4, 1.4, 2, "p1", -20) + e(35.4, 69.8, 1.4, 2, "p1", 25) + e(32, 68.4, 1.4, 2, "p2") + stroke("M32 66.6v-3", "l2", 1.3) + leaf(32, 63.8, 5, 2.3, -40, "l1") + leaf(32, 63.8, 4.6, 2.1, -140, "g3"),
};

const SPROUTS = {
  tree: () => shadow(9) + mound(9) + stroke("M32 70V57", "l2", 2.2) + p("M32 62.4c-5.4.6-9.2-2.2-9.6-7.4 5.2-.6 9 2.2 9.6 7.4z", "g1") + p("M32 59c.2-5.4 3.8-9 9.4-8.6.2 5.6-3.6 9-9.4 8.6z", "g3") + c(32, 55.6, 2, "g1"),
  cherry: () => shadow(9) + mound(9) + stroke("M32 70.5c0-5 .6-9 -1-13.4", "t1", 2) + stroke("M31.6 62c2-2 3.6-2.8 6-3.2", "t1", 1.4) + leaf(31.2, 60, 8.6, 3.2, -150, "l1") + leaf(37.6, 58.8, 7.6, 3, -30, "l2") + c(30.8, 56.2, 2.6, "g2") + c(30.4, 55.6, 2, "g1") + c(38.2, 57.6, 1.6, "g1"),
  pine: () => shadow(8) + mound(9) + stroke("M32 70v-5", "t1", 2.2) + `<path d="M32 50L38.4 64H25.6z" style="fill:var(--g2);stroke:var(--g2);stroke-width:3;stroke-linejoin:round"/>` + `<path d="M32 50L25.6 64H32.6C32.4 59 32.2 54 32 50z" style="fill:var(--g1);stroke:var(--g1);stroke-width:3;stroke-linejoin:round"/>`,
  sunflower: () => shadow(9) + mound(9) + stroke("M32 70V53", "t1", 2.2) + p("M32 61.4c-5.6.6-9.6-2.4-10-7.8 5.6-.6 9.6 2.4 10 7.8z", "g1") + p("M32 57.6c.2-5.6 4-9.4 9.8-9 .2 5.8-3.8 9.4-9.8 9z", "g3") + c(32, 52.4, 2.3, "g2"),
  tulip: () => shadow(8) + mound(9) + p("M31 71c-3.4-5-4.6-10.6-3.2-16.6 2.4 4.6 4.6 9.6 5.6 16.6z", "g1") + p("M33 71c3.2-4.4 5.2-9.4 4.6-15.2-2.8 4.2-5 8.8-6.4 15.2z", "g2") + p("M31.6 71c-.4-4 0-8 1.4-12 1.2 4 1.2 8 .6 12z", "g3"),
  daisy: () => shadow(10) + mound(9) + leaf(32, 68.4, 10, 3.4, -160, "g1") + leaf(32, 68.4, 10, 3.4, -20, "g2") + leaf(32, 68, 9, 3.2, -118, "g3") + leaf(32, 68, 9, 3.2, -62, "g1") + stroke("M32 68v-8", "t1", 1.4) + c(32, 58.6, 2, "f2") + c(32, 58.2, 1.5, "f1"),
};

const HALVES = {
  tree: () => shadow(12) + p("M30.4 75.4 31.2 52c.3-1.2 1.3-1.2 1.6 0l.8 23.4z", "t1") + p("M32.6 52.6l1 22.8h-1.2z", "t2")
    + crown([[25.5, 46, 8], [38.5, 46, 8], [32, 37, 10.5], [32, 47, 7]])
    + e(27.4, 34.6, 3.4, 2.2, "g3", -28),
  cherry: () => shadow(13) + p("M30.6 75.4c.6-6 .8-11 0-15.6l-4.4-6.6 1.6-.9 4.2 5.6 2.6-6.4 1.6.6-2.4 7.6c-.2 5 .2 10.8.6 15.7z", "t1")
    + crown([[22.5, 45, 7.5], [41.5, 45, 7.5], [27, 38, 8.5], [37, 38, 8.5], [32, 33, 8]])
    + c(25, 39.6, 1.5, "f1") + c(36.6, 35, 1.5, "f1") + c(39.6, 42, 1.3, "f2") + c(30, 32.6, 1.3, "f2") + c(31, 41, 1.3, "f1")
    + e(27, 31.8, 3.2, 2, "g3", -28),
  pine: () => shadow(10) + p("M30.2 75.4v-10h3.6v10z", "t1") + pineTier(46, 68, 12.4) + pineTier(32, 54, 9.6),
  sunflower: () => shadow(9) + stroke("M32 75V36", "t1", 2.6) + leaf(31, 62, 11, 4.4, -158, "g1") + leaf(33, 54, 10, 4, -24, "g2") + leaf(31, 46, 7.6, 3.2, -150, "g1")
    + petals(32, 33, 8, 4.4, 1.6, 2.8, "f1", 22) + c(32, 33, 4.8, "g2") + c(31.2, 32.2, 3.6, "g1") + e(30.4, 31.2, 1.2, .8, "g3", -30),
  tulip: () => shadow(9) + p("M30.8 75.4c-4.6-6.4-6.4-13.6-4.6-21.6 3 6.2 5.6 13 6.6 21.6z", "g1") + p("M33.2 75.4c4.4-5.6 6.6-12.2 5.8-19.6-3.4 5.6-6 11.4-7.8 19.6z", "g2")
    + stroke("M32 75V44", "t1", 2) + tulipHead(32, 41, 5.6),
  daisy: () => shadow(12) + leaf(32, 72, 12, 3.8, -168, "g1") + leaf(32, 72, 12, 3.8, -12, "g2") + leaf(32, 71.4, 10, 3.4, -130, "g3") + leaf(32, 71.4, 10, 3.4, -50, "g1")
    + stroke("M32 71c-.4-6 0-12 1.2-17", "t1", 1.5) + leaf(32.2, 63, 5.4, 2, -40, "g2") + daisyHead(33.2, 50.6, 11),
};

const FULLS = {
  tree: [
    () => shadow(19) + p("M28.6 75.6c1-3 1.4-8.4 1.6-22.6h3.6c.2 14.2.6 19.6 1.6 22.6z", "t1") + p("M33 53.4h.8c.2 14 .6 19.4 1.6 22.2h-1.8z", "t2") + stroke("M32.4 60.6c2.6-1.6 4.6-3.6 5.8-6", "t1", 2.2)
      + crown([[16, 41, 11], [48, 41, 11], [32, 45, 12], [22, 29, 12.5], [42, 29, 12.5], [32, 20, 13]], { fillers: [[32, 32, 13], [24, 38, 9], [40, 38, 9]] })
      + e(23.4, 21.6, 5.4, 3.4, "g3", -28) + c(34.4, 13.6, 1.9, "g3"),
    () => shadow(17) + p("M29 75.6c1-3 1.4-8 1.6-21.6h2.8c.2 13.6.6 18.6 1.6 21.6z", "t1") + p("M32.8 54.6h.6c.2 13.4.6 18.2 1.6 21h-1.6z", "t2")
      + crown([[32, 15, 12], [21, 26, 11.5], [43, 26, 11.5], [18, 39, 10.5], [46, 39, 10.5], [32, 44, 12]], { fillers: [[32, 29, 13], [24, 37, 8], [40, 37, 8]] })
      + e(24.6, 18, 4.8, 3.2, "g3", -32) + c(35.6, 9.6, 1.7, "g3"),
  ],
  cherry: [
    () => shadow(20) + p("M29.2 75.6c.6-6.4.8-12.6-.4-17.4l-7.6-9.4 2.2-1.6 7.4 8.2 3.4-10.4 2.4.8-2.6 11.8c-.4 6.2.4 12.6 1 18z", "t1")
      + stroke("M31 53.4l9.6-7.4", "t1", 2.2) + p("M32.8 60c.4 5.4.4 10.4.8 15.6h-1.4z", "t2")
      + crown([[13.5, 40, 8.5], [50.5, 40, 8.5], [21.5, 31, 10.5], [42.5, 31, 10.5], [32, 23, 11.5], [32, 35, 8.5]])
      + [[16, 36], [25, 27], [36, 20], [44, 34], [49, 41], [30, 38], [40, 26], [20, 42], [33, 30]].map(([x, y]) => c(x, y, 1.6, "f1")).join("")
      + [[22, 35], [39, 37], [29, 22], [47, 30], [13, 39], [34, 40]].map(([x, y]) => c(x, y, 1.4, "f2")).join("")
      + e(24, 23.6, 4.6, 2.8, "g3", -26) + e(46, 63.4, 1.6, 1, "g1", 30) + e(15.4, 67, 1.5, .9, "g2", -20),
    () => shadow(17) + p("M29.6 75.6c.6-6 .6-11.4-.2-16.4l-5-8.2 2-1.2 4.8 6.6 2.4-9.6 2.2.6-1.8 10.8c-.4 6 .2 11.8.8 17.4z", "t1")
      + p("M32.8 59.6c.4 5.4.4 10.6.8 16h-1.4z", "t2")
      + crown([[18, 38, 9.5], [46, 38, 9.5], [25, 27, 11], [40, 27, 11], [32, 17, 10.5], [32, 33, 9]])
      + [[19, 34], [27, 24], [37, 16], [44, 30], [47, 40], [30, 33], [40, 22], [22, 41]].map(([x, y]) => c(x, y, 1.6, "f1")).join("")
      + [[24, 33], [38, 33], [30, 18], [46, 25], [34, 38]].map(([x, y]) => c(x, y, 1.4, "f2")).join("")
      + e(26.4, 19, 4.4, 2.8, "g3", -30) + e(47, 64, 1.6, 1, "g1", 30),
  ],
  pine: [
    () => shadow(14) + p("M29.6 75.6v-14h4.8v14z", "t1") + p("M32.6 61.6h1.8v14h-1.8z", "t2")
      + pineTier(40, 66, 18) + pineTier(25, 51, 14.4) + pineTier(10, 36, 10.6),
    () => shadow(12) + p("M30 75.6v-12h4v12z", "t1") + p("M32.6 63.6h1.4v12h-1.4z", "t2")
      + pineTier(47, 68, 15) + pineTier(34, 55, 12.6) + pineTier(21, 42, 10) + pineTier(8, 28, 7.4),
  ],
  sunflower: [
    () => shadow(12) + stroke("M32 75c-.6-14 .2-28-1-50", "t1", 3) + leaf(31.6, 64, 15, 5.6, -160, "g1") + leaf(32, 54, 14, 5.4, -22, "g2") + leaf(31.4, 43, 11, 4.4, -150, "g1") + leaf(31.6, 36, 8, 3.4, -30, "g2")
      + sunHead(31, 19, 17),
    () => shadow(13) + stroke("M32 75c-.6-14 .2-28-1-50", "t1", 3) + stroke("M32 64c3-3 6.6-5 9-8", "t1", 2.2) + leaf(31.6, 66, 14, 5.4, -160, "g1") + leaf(32, 56, 12, 4.8, -24, "g2") + leaf(31.4, 44, 10.6, 4.2, -150, "g1")
      + sunHead(42.6, 52, 10) + sunHead(31, 19, 16.4),
  ],
  tulip: [
    () => shadow(14) + stroke("M32 75V26M32 75c-2-12-6-21-11-28M32 75c2-11 6-19 12-26", "t1", 2)
      + p("M29 75.6c-6.6-7.6-9.4-16-7.6-26 4.2 7.2 7.6 15.4 9.6 26z", "g1") + p("M35 75.6c6.4-7 9.6-15.4 8.6-24.6-4.6 6.6-8 14.2-10.4 24.6z", "g2") + p("M31 75.6c-1-6.8-.4-13 2-19 1.6 6.4 1.4 12.6.4 19z", "g3")
      + tulipHead(20.6, 42.4, 7.4) + tulipHead(44.4, 45.4, 7) + tulipHead(32, 22.6, 8.4),
    () => shadow(13) + stroke("M32 75c-1-15-4-26-6-34M32 75c1-12 4-20 9-26", "t1", 2)
      + p("M30 75.6c-6-7-8.4-15-6.8-24.4 4 6.8 7 14.4 8.8 24.4z", "g1") + p("M34 75.6c5.8-6.4 8.8-14.2 8-22.8-4.2 6.2-7.4 13.2-9.6 22.8z", "g2") + p("M30.6 75.6c-.6-6 .2-11.6 2.6-16.6 1.2 5.6.8 11-.6 16.6z", "g3")
      + tulipHead(41.4, 42.4, 7.6) + tulipHead(25.6, 33, 8.4),
  ],
  daisy: [
    () => shadow(17) + stroke("M32 72c0-8-3-14-9.6-20M32 72c0-12 .6-22 1.6-32M32 72c1.6-6 5.4-12 11-15.6", "t1", 1.5)
      + leaf(32, 73, 17, 4.6, -172, "g1") + leaf(32, 73, 17, 4.6, -8, "g2") + leaf(32, 72.4, 14, 4.2, -140, "g3") + leaf(32, 72.4, 14, 4.2, -40, "g1") + leaf(32, 72, 11, 3.8, -100, "g2") + leaf(32, 72, 11, 3.8, -74, "g1")
      + leaf(27, 59, 6, 2.2, -150, "g2") + leaf(38.4, 61.6, 6, 2.2, -30, "g1")
      + daisyHead(21.6, 50, 11.6) + daisyHead(44, 55.6, 10.4) + daisyHead(33.4, 36.4, 13.4),
    () => shadow(16) + stroke("M32 72c-.6-10-2.6-18-6.4-26M32 72c1-8 3.6-14.6 8-20", "t1", 1.5)
      + leaf(32, 73, 16, 4.6, -170, "g1") + leaf(32, 73, 16, 4.6, -10, "g2") + leaf(32, 72.4, 13, 4.2, -136, "g3") + leaf(32, 72.4, 13, 4.2, -44, "g1") + leaf(32, 72, 10, 3.8, -90, "g2")
      + leaf(29.4, 58, 6, 2.2, -150, "g1") + daisyHead(40.4, 49.6, 11.6) + daisyHead(25.4, 42, 13) + daisyHead(48, 64, 7.6) + daisyHead(16.6, 64.6, 7),
  ],
};

const STAGE_NAMES = ["種子", "小苗", "半大", "長滿"];

function symbolBody(species, stage, variant = 0) {
  if (stage === 0) return SEEDS[species]();
  if (stage === 1) return SPROUTS[species]();
  if (stage === 2) return HALVES[species]();
  return FULLS[species][variant % FULLS[species].length]();
}

const symbolId = (species, stage, variant = 0) => `gp-${species}-${stage}${stage === 3 ? "abc"[variant] : ""}`;

// 整頁一份的 <symbol> 庫：目前選的那種植物的全部階段＋其他五種的「長滿 a」（選單縮圖用）。
// 放在小島裡（不能 display:none，否則 Safari 不畫 <use>）。
export function gardenDefs(species) {
  const out = [];
  for (const { value } of GARDEN_SPECIES) {
    const stages = value === species ? [0, 1, 2] : [];
    for (const stage of stages) out.push([value, stage, 0]);
    const variants = value === species ? FULLS[value].length : 1;
    for (let v = 0; v < variants; v += 1) out.push([value, 3, v]);
  }
  return `<svg class="garden-defs" width="0" height="0" aria-hidden="true" focusable="false"><defs>${out.map(([sp, st, v]) => `<symbol id="${symbolId(sp, st, v)}" viewBox="0 0 64 80">${symbolBody(sp, st, v)}</symbol>`).join("")}</defs></svg>`;
}

// 對照表、比稿用：一個不靠 <symbol> 的完整 SVG
export function standalonePlant(species, stage, variant = 0, vars = paletteVars(species)) {
  return `<svg class="plant-art" viewBox="0 0 64 80" style="${varsToStyle(vars)}" aria-hidden="true">${symbolBody(species, stage, variant)}</svg>`;
}

// ---------- 顏色運算 ----------
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function mix(hex, toward, amount) {
  if (amount <= 0) return hex;
  const a = hexToRgb(hex), b = hexToRgb(toward);
  return "#" + a.map((v, i) => Math.round(v + (b[i] - v) * amount).toString(16).padStart(2, "0")).join("");
}
function paletteVars(species, tint) {
  return { ...BASE, ...PALETTES[species], ...(tint || {}) };
}
function varsToStyle(vars) {
  return Object.entries(vars).map(([k, v]) => `--${k}:${v}`).join(";");
}

// 選單縮圖：長滿 a，用基本色（雛菊的白花在白底按鈕上太淡，縮圖的後排花瓣加深）
const THUMB_TINTS = { daisy: { f2: "#cdb48a" } };
export function gardenThumb(species) {
  return `<svg class="gp-thumb" viewBox="2 2 60 76" style="${varsToStyle(paletteVars(species, THUMB_TINTS[species]))}" aria-hidden="true" focusable="false"><use href="#${symbolId(species, 3, 0)}"/></svg>`;
}

// ---------- 偽亂數（固定種子） ----------
function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- 位置表 ----------
// x＝橫向百分比、bottom＝離小島地面的 px（越大越後面）、scale＝這一格的基本大小。
// 排列順序照「第幾株」：1 株在正中、2～3 株往後成三角、4～5 株補前排左右（正在長大的小苗才看得到），6 株起往後排補空隙，前排正中兩側最後補（12 株時最大、蓋在最前面）。
// 每一格的後排位置都對著前排兩株之間的空隙，樹頂從縫裡露出來。
export const FOREST_LAYOUT = [
  { x: 50, bottom: 22, scale: 1.04 },
  { x: 30, bottom: 46, scale: .94 },
  { x: 70, bottom: 42, scale: .96 },
  { x: 20, bottom: 12, scale: 1.0 },
  { x: 80, bottom: 14, scale: .98 },
  { x: 41, bottom: 70, scale: .82 },
  { x: 60, bottom: 76, scale: .78 },
  { x: 36, bottom: 2, scale: 1.08 },
  { x: 13, bottom: 50, scale: .86 },
  { x: 87, bottom: 52, scale: .84 },
  { x: 24, bottom: 74, scale: .74 },
  { x: 64, bottom: 0, scale: 1.1 },
];
const HAZE = "#dfeee8";            // 遠處往這個淡藍綠色靠
const SPECIES_SIZE = { tree: 1, cherry: 1, pine: 1.1, sunflower: 1.06, tulip: 1.14, daisy: 1.06 };

// 正在長大那株（零頭 1–999）：< 500 小苗、其餘半大。種子只留給 0 元（主線 2026-12-12 拍板）。
// 同一個階段裡再依零頭慢慢變大：小苗 1.15→1.55 倍（小苗本身畫得矮）、半大 0.82→1.05 倍，多存一點就看得出長高
export function growingStage(remainder) {
  return remainder < 500 ? 1 : 2;
}
function growingScale(remainder) {
  return remainder < 500 ? 1.15 + .4 * (remainder / 500) : .82 + .23 * ((remainder - 500) / 500);
}

// 一株的外觀參數（只跟「孩子＋第幾格」有關）
function plantLook(seedKey, index, species) {
  const rand = rng(hashString(`${seedKey}#${index}`));
  const look = {
    dx: (rand() - .5) * 5,           // ±2.5%
    db: (rand() - .5) * 8,           // ±4px
    size: .92 + rand() * .16,        // 0.92–1.08
    tilt: (rand() - .5) * 5,         // ±2.5deg
    flip: rand() < .5 ? -1 : 1,
    tone: (rand() - .5) * 2,         // −1…1：葉色往亮或往暗
    variantRoll: rand(),
    tintRoll: rand(),
    swayDelay: -(rand() * 7),
    swayDur: 5.6 + rand() * 2.4,
  };
  const variants = FULLS[species].length;
  look.variant = Math.min(variants - 1, Math.floor(look.variantRoll * variants));
  const tints = FLOWER_TINTS[species];
  look.tint = tints ? tints[Math.min(tints.length - 1, Math.floor(look.tintRoll * tints.length))] : null;
  return look;
}

function plantVars(species, look, haze) {
  const vars = paletteVars(species, look.tint);
  const out = {};
  for (const [key, value] of Object.entries(vars)) {
    let v = value;
    if (key !== "sh") {
      // 葉與主體做 ±7% 明暗微調（往白或往深綠），花和樹幹只調一半
      const strength = /^[gl]/.test(key) ? .07 : .035;
      v = look.tone >= 0 ? mix(v, "#ffffff", look.tone * strength) : mix(v, "#163a31", -look.tone * strength);
      v = mix(v, HAZE, haze);
    }
    out[key] = v;
  }
  return out;
}

// 依金額排出整片森林（給 islandGarden 用）。回傳每株的 class、style 字串與 <use> 的 symbol id。
export function forestPlan({ value, species, seedKey }) {
  const fullPlants = Math.floor(value / 1000);
  const remainder = value % 1000;
  const visualCount = value > 0 ? Math.min(12, Math.max(1, fullPlants + (remainder ? 1 : 0))) : 0;
  const forestMaturity = 1 + Math.min(.28, Math.floor(fullPlants / 12) * .07);
  const sway = species === "tree" || species === "cherry" || species === "pine" ? .7 : 1.3;
  const plants = Array.from({ length: visualCount }, (_, index) => {
    const growing = index === fullPlants && remainder > 0 && fullPlants < visualCount;
    const slot = FOREST_LAYOUT[index];
    const look = plantLook(seedKey, index, species);
    const bottom = Math.max(0, slot.bottom + look.db);
    const depth = Math.min(1, Math.max(0, (bottom - 10) / 66));   // 0 前排 … 1 最後排
    const stage = growing ? growingStage(remainder) : 3;
    const growScale = growing ? growingScale(remainder) : forestMaturity;
    const scale = slot.scale * look.size * SPECIES_SIZE[species] * growScale;
    const vars = plantVars(species, look, depth * .26);
    const style = [
      `--plant-x:${(slot.x + look.dx).toFixed(1)}%`,
      `--plant-bottom:${bottom.toFixed(1)}px`,
      `--plant-scale:${scale.toFixed(3)}`,
      `--plant-tilt:${look.tilt.toFixed(1)}deg`,
      `--plant-depth:${Math.round(200 - bottom)}`,
      `--plant-flip:${look.flip}`,
      `--sway-delay:${look.swayDelay.toFixed(2)}s`,
      `--sway-dur:${look.swayDur.toFixed(2)}s`,
      `--sway-amp:${sway}deg`,
      varsToStyle(vars),
    ].join(";");
    return { growing, stage, style, href: `#${symbolId(species, stage, look.variant)}` };
  });
  // 0 元：一顆種子在正中
  const seed = visualCount ? null : {
    style: `--plant-x:50%;--plant-bottom:22px;--plant-scale:1.5;--plant-tilt:0deg;--plant-depth:150;--plant-flip:1;--sway-delay:0s;--sway-dur:7s;--sway-amp:.6deg;${varsToStyle(paletteVars(species))}`,
    href: `#${symbolId(species, 0)}`,
  };
  return { fullPlants, remainder, visualCount, plants, seed };
}

export const _internal = { STAGE_NAMES, symbolId, FULLS, PALETTES };
