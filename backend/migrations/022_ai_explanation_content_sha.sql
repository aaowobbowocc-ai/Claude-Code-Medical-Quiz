-- 022_ai_explanation_content_sha.sql
-- AI 參考解答加「內容指紋」，讓題目被修改之後舊解說自動失效。
--
-- 背景：cache_key 是 `exam:<examId>:<questionId>`，只認 id 不認內容。
-- 題庫修復一律「就地覆寫保留 id」，所以題目換了內容、id 沒變，舊解說會
-- 永遠留著。2026-12-21 全站稽核 171,609 列：1,743 列整篇在講別題、
-- 288 列在評論一段已經被修掉的爛文字。
--
-- 做法：存一個 question 內容的 sha1（題幹＋選項＋答案，NFKC 正規化後取前 16 碼）。
-- 讀取時比對，不符就當快取沒中 → 重新生成。
--
-- ⚠️ 跑完這支之後**一定要先跑 scripts/backfill-explanation-sha.js**
--    把現有 171,609 列的 sha 回填（等於承認現狀是對的），
--    否則每一列都會被判成不符，全站解說一次失效。
--    回填完成前，ai.js 對 content_sha IS NULL 的列一律視為有效。

ALTER TABLE ai_explanations ADD COLUMN IF NOT EXISTS content_sha text;

COMMENT ON COLUMN ai_explanations.content_sha IS
  '題目內容指紋（題幹+選項+答案的 sha1 前 16 碼）。與現行題目不符時視為快取沒中。NULL = 尚未回填，視為有效。';
