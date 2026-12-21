/**
 * 題目內容指紋 —— AI 參考解答快取的失效依據。
 *
 * 為什麼需要：cache_key 只有 `exam:<examId>:<questionId>`，不認內容。
 * 題庫修復一律就地覆寫保留 id，所以題目改了、id 沒變，舊解說永遠留著
 * （2026-12-21 全站 1,743 篇在講別題）。存一份內容 sha，讀取時比對就能自動失效。
 *
 * ⚠️ 寫入端（ai.js、generate-cache-explanations.js、import-explanations.js）
 *    和回填端（backfill-explanation-sha.js）必須用**同一支**算，
 *    任何一邊自己抄一份都會讓全站解說一次失效。
 */
const crypto = require('crypto');

// NFKC：考選部 PDF 夾帶大量 CJK 相容表意字，字形相同碼位不同（見 project_nfc_normalize）。
// 不正規化的話，同一題在不同次讀取會算出不同的 sha。
// 空白全部收掉 —— 純排版差異不應該讓解說失效。
const nz = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '');

/**
 * @param {{question?:string, question_text?:string, options?:object, answer?:string}} q
 * @returns {string|null} 16 碼 hex；題目不完整時回 null（呼叫端一律視為有效、不要失效）
 */
function questionContentSha(q) {
  if (!q) return null;
  const stem = nz(q.question || q.question_text);
  const opts = q.options || {};
  // 固定 key 順序，不要靠物件的插入順序 —— 不同來源讀進來的順序可能不同
  const optStr = Object.keys(opts).sort().map((k) => k + '=' + nz(opts[k])).join('|');
  if (!stem && !optStr) return null;
  return crypto.createHash('sha1').update(stem + '\u0000' + optStr + '\u0000' + nz(q.answer)).digest('hex').slice(0, 16);
}

module.exports = { questionContentSha };
