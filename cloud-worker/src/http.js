// Worker 與 DO 共用的 HTTP 小工具（讀本文上限、錯誤型別、亂數、雜湊）。readJson 照 sync 分支 sync-worker/src/index.js 已驗收的寫法。

export class HttpError extends Error {
  constructor(status, code, extra) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

/* 讀本文：先看 Content-Length，超過就不讀；沒有 Content-Length（分段傳）就邊讀邊數 bytes，超過上限立刻中止。
   parse 預設 JSON.parse；DO 開啟時傳 core.js 的 safeJsonParse（它丟的 HttpError 原樣往外丟） */
export async function readJson(request, maxBytes, parse = JSON.parse) {
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader !== null && Number(lengthHeader) > maxBytes) throw new HttpError(413, "too_large");
  let text = "";
  if (request.body) {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (error) {}
        throw new HttpError(413, "too_large");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    text = new TextDecoder().decode(bytes);
  }
  try {
    const value = parse(text || "null");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not object");
    return value;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "bad_request");
  }
}

export function randomHex(bytes) {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buffer].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// 定時比較兩個雜湊字串（開通碼）：不管哪一個字元先不同，都把全部字元比完
export function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  return diff === 0;
}

export const FAMILY_ID = /^[0-9a-f]{32}$/;
export const DEVICE_ID = /^[0-9a-f]{32}$/;
export const TOKEN = /^[0-9a-f]{64}$/;

// 裝置角色：'parent'（家長裝置，預設；角色出現以前加入的每一台都是）｜'child'（孩子共用的平板）。
// 存起來的值只有這兩種；讀到其他（舊資料沒有這一欄、attachment 沒帶）一律當 parent
export const ROLES = ["parent", "child"];
export const roleOf = (value) => (value === "child" ? "child" : "parent");
// POST /v1/pair 本文的 role：沒給（undefined／null）＝parent；給了就只能是 'parent'／'child'，其他 400（不悄悄當成家長碼）
export function pairRole(value) {
  if (value === undefined || value === null) return "parent";
  if (ROLES.includes(value)) return value;
  throw new HttpError(400, "bad_request");
}

// 裝置名稱（「媽媽的手機」）：去掉控制字元，最多 40 字；沒給就空字串
export function cleanLabel(value) {
  return Array.from(String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim()).slice(0, 40).join("");
}
