/**
 * 判定「這一題的四個選項其實是圖」。
 *
 * 解析器把選項格解成空字串時有兩種完全不同的原因，處理方式剛好相反：
 *   1. 選項本身就是圖（中藥材照片、化學結構式、臨床照片）
 *      → 存 `(圖)×4` ＋ `incomplete: 'image_options'`，之後用切圖工具補上
 *   2. 字型沒有 Unicode 對應，字畫得出來但抽不出來（上下標、IPA）
 *      → 只能渲染後目視轉錄，**不可以**當成圖題
 * 把 2 誤判成 1，會讓一題本來有文字選項的題永遠顯示「(圖)」。
 * 所以這裡只認一條**精確**的判準，寧可漏判（漏判只是少收一題）。
 *
 * 判準：題號範圍內剛好 4 個夠大的 image block。
 * 這跟 crop-option-images-geometric.js 切圖時用的是同一條，
 * 判得出來的題才切得出圖，不會出現「收進來卻永遠補不到圖」。
 *
 * ⚠️ 化學結構式是**向量繪圖**，PDF 裡沒有 image block，這支一律判不出來
 *    （要走 crop-option-images-vector.js）。那類目前只能人工指定。
 */
const MIN_DIM = 40;   // 比這小的 image block 是印刷裝飾，不是選項圖

/*
 * 題號的三種版型：獨占一列的「3」、「3.」、以及「3 下列…」。
 * ⚠️ 一定要用字面 regex。用 new RegExp('^\\s*'+n+...) 組字串的話，
 *    腳本經過 heredoc 會被吃掉一層反斜線變成 `^s*3s*`，而且因為
 *    `s*` 可以匹配零個 s，測「3」還是會過 —— 壞得完全沒有症狀。
 */
const LEAD = /^\s*(\d{1,3})\s*(?:[.．、]\s*|\s+\S|$)/;
const NUM_MAX_X = 110;        // 題號一定印在左邊界
const MIN_SPAN = 50;          // 選項標記到下一題之間至少要這麼高才塞得下四張圖

/*
 * 選項標記的兩種版型：私用區的 ⒶⒷⒸⒹ（U+E18C–E18F，見 reference_option_markers）
 * 與醫事類常見的「A.」。兩種都要認，不然整卷靜默跳過。
 */
const LETTER_OF = { '': 'A', '': 'B', '': 'C', '': 'D' };
const OPT_MARK = /^(?:[-]|\(([A-D])\)|([A-D])\s*[.．、])/;

/** 這一列如果是題號列，回傳題號，否則 null */
function leadNumber(line) {
  if (line.x >= NUM_MAX_X) return null;
  const m = LEAD.exec(line.t);
  if (!m) return null;
  const n = Number(m[1]);
  /*
   * ⚠️ 0 不是題號。供需曲線圖左下角的原點「0」就印在左邊界附近
   *   （鐵路 100110 公民與英文 #9），被當成下一題的話，選項圖會從原點切斷，
   *   X 軸的「0 Q* 數量」整排不見 —— 圖看起來還是完整的，很難發現。
   */
  return n >= 1 ? n : null;
}

/**
 * @param mupdf  已 import 的 mupdf 模組
 * @param buf    試題卷 PDF
 * @returns {{[題號]: {imgs:4, page:number, top:number, bot:number}}}
 *          只收判定為「選項是圖」的題號。
 */
function detectImageOptions(mupdf, buf) {
  const doc = mupdf.Document.openDocument(
    buf instanceof Uint8Array ? buf : new Uint8Array(buf), 'application/pdf');
  const pages = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const pg = doc.loadPage(p);
    const st = JSON.parse(pg.toStructuredText('preserve-images').asJSON());
    const lines = [], imgs = [];
    for (const b of st.blocks || []) {
      if (b.type === 'image') {
        if (b.bbox.w >= MIN_DIM && b.bbox.h >= MIN_DIM) imgs.push(b.bbox);
        continue;
      }
      for (const l of b.lines || []) {
        const t = String(l.text || '');
        if (t.trim()) lines.push({ y: l.bbox.y, x: l.bbox.x, t });
      }
    }
    lines.sort((a, b) => a.y - b.y || a.x - b.x);
    pages.push({ lines, imgs, bb: pg.getBounds() });
  }

  const out = {};
  for (let pi = 0; pi < pages.length; pi++) {
    const { lines, imgs, bb } = pages[pi];
    for (let i = 0; i < lines.length; i++) {
      const n = leadNumber(lines[i]);
      if (n === null) continue;
      const top = lines[i].y - 2;
      /*
       * 下界＝同頁的下一題題號；找不到就取頁底。題跨頁時只算本頁那半截，
       * 所以「4 張圖掉在換頁處」會漏判——漏判比誤判安全。
       */
      let bot = bb[3];
      for (let k = i + 1; k < lines.length; k++) {
        if (lines[k].y > lines[i].y + 4 && leadNumber(lines[k]) === n + 1) {
          bot = lines[k].y - 2;
          break;
        }
      }
      const within = imgs.filter(b => b.y >= top && b.y < bot);
      if (within.length === 4) { out[n] = { kind: 'photo', imgs: 4, page: pi, top, bot }; continue; }

      /*
       * 向量繪圖（化學結構式）：PDF 裡沒有 image block，是用線段畫的。
       * 認法是「四個選項標記後面全都沒有字，而且它們佔掉的版面高度遠超過
       * 一般文字選項」—— 圖就畫在那片空白裡。
       */
      /*
       * 這裡刻意**不**要求「完全沒有 image block」。藥師一階 099130 卷一 #48
       * 的結構式之間夾了一塊 90×42 的小圖，卷三 #56 是四張照片有一張被切到
       * 下一頁（只數到 3 張）—— 兩題都是貨真價實的圖選項，卻會被這條擋掉。
       * 張數剛好 4 的已經在上面收走了，剩下的就交給「標記後面沒字＋版面夠高」判。
       */
      const marks = [];
      for (const l of lines) {
        if (l.y < top || l.y >= bot) continue;
        const m = OPT_MARK.exec(l.t);
        if (m) marks.push({ letter: m[1] || m[2] || LETTER_OF[m[0][0]], y: l.y, tail: l.t.slice(m[0].length) });
      }
      const letters = marks.map(m => m.letter);
      /*
       * ⚠️ 同一個字母出現兩次就放棄。放射師 099010 #4 的示意圖裡印了
       *    (A)(B)(C)(D) 當圖說，底下才是真正的文字選項「(A) 20°…」——
       *    分不出哪一組是選項的時候，收進來一定是錯的。
       */
      if (letters.length !== 4 || new Set(letters).size !== 4) continue;
      if (marks.some(m => m.tail.trim())) continue;               // 標記後面有字＝文字選項
      if (bot - marks[0].y < MIN_SPAN) continue;                  // 版面高度不夠塞圖
      out[n] = { kind: 'vector', imgs: 0, page: pi, top, bot };
    }
  }
  return out;
}

module.exports = { detectImageOptions, leadNumber, OPT_MARK, LETTER_OF, MIN_DIM, MIN_SPAN };
