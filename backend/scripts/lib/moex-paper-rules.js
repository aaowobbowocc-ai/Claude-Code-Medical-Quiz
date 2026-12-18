/**
 * 從考選部原卷抓「畫出來的水平細線」＝英文填空的底線，連同文字的幾何位置。
 *
 * 為什麼需要：填空格在 PDF 裡**不是底線字元，是一條畫出來的向量線**。
 * 文字層抽出來只剩一段空白（mupdf 保留連續空白、pdfjs 折成一個空格），
 * 題庫存進去之後 HTML 又把連續空白折掉，使用者看到的是
 *   「It is believed that the have been living on ...」
 * 完全看不出要填哪裡（見 project_collapsed_blanks）。
 *
 * 「題幹裡有一段連續空白」這個訊號本身**不能當判準**，實測三種假陽性：
 *   · 齊行排版把字距撐開：lawyer1 106120 法學英文「who shall   have   self-control   of」
 *     ——整行每個字之間都是三格空白，真正的空格反而一點痕跡都沒留
 *   · 字型吃掉希臘字母：pharma1 106020 卷二「異構物     -alanine」（原本是 α-／β-）
 *   · 檢驗值表格的欄位間隔：vet 111100「心跳速率：104次/分鐘    呼吸速率：panting」
 * 所以唯一可信的 ground truth 是**原卷上那條線**：線的 y 落在該列基線上、
 * x 落在文字間隙裡，才算真的有一格填空。
 *
 * 座標一律換算成「左上原點、y 往下」的頁面座標（跟 mupdf structured text 同一套），
 * 這樣兩邊的 bbox 可以直接比。實測 customs 108050 英文卷第 1 頁 4 題全部吻合：
 *   #4 文字間隙 x=168.2→206.6、底線 x=170.7→200.6，列基線 y=708.1、線 y=709.4。
 */
/** 載入 pdfjs（legacy build，Node 用）。向量線只有 pdfjs 的 operator list 拿得到。 */
async function loadPdfjs() {
  return await import('pdfjs-dist/legacy/build/pdf.mjs');
}

/**
 * 回傳整份 PDF 每一頁的 { rules, lines }。
 *   rules: { x0, x1, y }           畫出來的水平細線
 *   lines: { y, it[] }             一列，it 是**逐字**的 { s, x, y, w }
 *
 * 文字走 mupdf 的 StructuredText.walk（逐字 quad），線走 pdfjs 的 operator list。
 * **不能兩邊都用 pdfjs**：pdfjs 的 getTextContent 常常把一整行吐成一個 item
 *（學測 gsat_100_en #13 整行只有一個 item），於是「底線前面是哪幾個字」算不出來，
 * 明明抓到線也只能放棄。mupdf 則拿不到向量線。兩邊的座標都是左上原點、y 往下，
 * 實測對得上（customs 108050 #4：列基線 708.1、線 709.4）。
 */
async function readPaperGeometry(buf, pdfjsMod) {
  const pdfjs = pdfjsMod || (await loadPdfjs());
  const mupdf = await import('mupdf');
  const OPS = pdfjs.OPS;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: false }).promise;
  const mdoc = mupdf.Document.openDocument(buf, 'application/pdf');
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    // ── 文字：逐字 quad ──
    const lines = [];
    let cur = null;
    try {
      mdoc.loadPage(p - 1).toStructuredText().walk({
        beginLine() { cur = { y: 0, it: [] }; lines.push(cur); },
        endLine() { cur = null; },
        onChar(ch, origin, font, size, quad) {
          if (!cur) { cur = { y: 0, it: [] }; lines.push(cur); }
          const x0 = Math.min(quad[0], quad[4]);
          const x1 = Math.max(quad[2], quad[6]);
          cur.it.push({ s: ch, x: x0, y: origin[1], w: x1 - x0 });
        },
      });
    } catch (e) { /* 沒有文字層的卷：lines 留空，下面照樣不會誤報 */ }
    for (const L of lines) {
      L.it.sort((a, b) => a.x - b.x);
      L.y = L.it.length ? L.it.map((i) => i.y).sort((a, b) => a - b)[Math.floor(L.it.length / 2)] : 0;
    }

    // ── 向量線：要自己疊 CTM，constructPath 的座標是使用者空間 ──
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const ol = await page.getOperatorList();
    const mul = (a, b) => [
      a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
    ];
    const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    const rules = [];
    let pend = null;
    for (let i = 0; i < ol.fnArray.length; i++) {
      const fn = ol.fnArray[i];
      const a = ol.argsArray[i];
      if (fn === OPS.save) stack.push(ctm.slice());
      else if (fn === OPS.restore) ctm = stack.pop() || ctm;
      else if (fn === OPS.transform) ctm = mul(ctm, a);
      else if (fn === OPS.constructPath) {
        const [ops, co] = a;
        let k = 0;
        const pts = [];
        for (const op of ops) {
          if (op === OPS.moveTo || op === OPS.lineTo) { pts.push([co[k], co[k + 1]]); k += 2; }
          else if (op === OPS.curveTo) { pts.push([co[k + 4], co[k + 5]]); k += 6; }
          else if (op === OPS.rectangle) {
            const [x, y, w, h] = [co[k], co[k + 1], co[k + 2], co[k + 3]];
            pts.push([x, y], [x + w, y + h]); k += 4;
          }
        }
        pend = pts.map(([x, y]) => ap(ctm, x, y));
      } else if ((fn === OPS.fill || fn === OPS.stroke || fn === OPS.eoFill) && pend) {
        const xs = pend.map((q) => q[0]);
        const ys = pend.map((q) => q[1]);
        const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
        // 寬 > 8pt、高 < 4pt 才算「線」
        if (x1 - x0 > 8 && y1 - y0 < 4) rules.push({ x0, x1, y: vp.height - y1 });
        pend = null;
      }
    }
    pages.push({ page: p, rules, lines: lines.filter((L) => L.it.length) });
  }
  return pages;
}

/**
 * 一列裡的「文字間隙」。只回傳寬度夠大的（預設 > 8pt）。
 * pdfjs 會把一行切成好幾個 item，間隙就是前一個 item 的右緣到下一個的左緣。
 */
function lineGaps(L, minW) {
  const out = [];
  const lim = minW == null ? 8 : minW;
  for (let k = 1; k < L.it.length; k++) {
    const prev = L.it[k - 1];
    const g = L.it[k].x - (prev.x + prev.w);
    if (g > lim) out.push({ i: k, x0: prev.x + prev.w, x1: L.it[k].x, w: g, before: prev.s, after: L.it[k].s });
  }
  return out;
}

/**
 * 該列基線上有沒有底線？y 容差刻意不對稱：線畫在基線上或略下方
 * （實測線 y 709.4 vs 基線 708.1），往上給 3pt、往下給 9pt。
 */
function rulesOnLine(rules, L) {
  return rules.filter((r) => r.y > L.y - 3 && r.y < L.y + 9);
}

/** 間隙與底線是不是同一格？要求底線有一半以上落在間隙內。 */
function gapHasRule(gap, rules) {
  for (const r of rules) {
    const ov = Math.min(gap.x1, r.x1) - Math.max(gap.x0, r.x0);
    if (ov > 0 && ov >= (r.x1 - r.x0) * 0.5) return r;
  }
  return null;
}

module.exports = { loadPdfjs, readPaperGeometry, lineGaps, rulesOnLine, gapHasRule };
