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

export const FAMILY_ID = /^[0-9a-f]{32}$/;
export const DEVICE_ID = /^[0-9a-f]{32}$/;
export const TOKEN = /^[0-9a-f]{64}$/;

// 裝置名稱（「媽媽的手機」）：去掉控制字元，最多 40 字；沒給就空字串
export function cleanLabel(value) {
  return Array.from(String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim()).slice(0, 40).join("");
}
