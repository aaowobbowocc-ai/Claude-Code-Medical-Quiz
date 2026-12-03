#!/usr/bin/env node
// 找「沒有文字層的掃描卷」：考選部有些卷整頁是影像，mupdf 只抽得到頁首。
// 這種卷會讓 readPaperOptions 回「認不得選項標記」、五支補圖工具全部回報 0 張，
// 題庫的文字因此是第三方的壞 OCR，而且題庫自己看起來完全正常。
//   見 project_scanned_paper_bad_ocr
//
//   node scripts/find-scanned-papers.js
//
// 2026-12-03 全站跑過一次：4,551 份快取卷裡只有 2 張**試題卷**是全掃描的
//   · tcm1 100140 中醫基礎醫學(二) —— 整卷 80 題壞 OCR，已重抄
//   · nursing 108020 精神科與社區衛生護理學 —— 題庫品質好，只有 13 處
// 其餘命中的是答案卷(A_)或圖多的卷(牙科X光/獸醫照片/呼吸器波形)，不是掃描檔。
//
// **跳過第 1 頁**：封面有考試名稱、注意事項，300 字左右，會把平均拉高到門檻之上。
// tcm1 100140 全卷 494 字裡有 302 字在封面，探前 4 頁會算成 88 字/頁而漏掉。
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', '_tmp', 'pdf-cache');
const PER_PAGE_MIN = 300;   // 正常考選部卷每頁約 1,000 字
const PROBE = [1, 2, 3];    // 0-based：第 2、3、4 頁

(async () => {
  const mupdf = await import('mupdf');
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.pdf'));
  const bad = [];
  let n = 0, skipped = 0, err = 0;
  for (const f of files) {
    if (++n % 500 === 0) process.stderr.write('\r' + n + '/' + files.length);
    let buf;
    try { buf = fs.readFileSync(path.join(DIR, f)); } catch { err++; continue; }
    if (buf.length < 2000) { skipped++; continue; }
    let doc, pages;
    try { doc = mupdf.Document.openDocument(buf, 'application/pdf'); pages = doc.countPages(); }
    catch (e) { err++; if (err <= 3) console.log('  讀不開範例 ' + f + ': ' + e.message.slice(0, 120)); continue; }
    if (pages < 2) { skipped++; continue; }           // 單頁的是答案卷／更正表
    const probe = PROBE.filter((i) => i < pages);
    let chars = 0;
    for (const i of probe) {
      let page = null, stext = null;
      try {
        page = doc.loadPage(i);
        stext = page.toStructuredText();
        const js = JSON.parse(stext.asJSON());
        for (const b of js.blocks || []) for (const l of b.lines || []) chars += (l.text || '').length;
      } catch { /* 解不開的頁當 0 字 */ }
      // mupdf 是 WASM，物件不會被 JS 的 GC 回收。不手動釋放的話掃到一半
      // 整個 heap 會滿，之後每一份都回 "malloc failed"，而且看起來很像
      // 「這些卷讀不開」—— 實際上是前面沒放掉。
      try { if (stext) stext.destroy(); } catch {}
      try { if (page) page.destroy(); } catch {}
    }
    try { doc.destroy(); } catch {}
    const per = Math.round(chars / probe.length);
    if (per < PER_PAGE_MIN) bad.push({ f, pages, per });
  }
  process.stderr.write('\n');
  console.log('掃了 ' + n + ' 份｜單頁或太小而略過 ' + skipped + '｜讀不開 ' + err);
  console.log('內文沒有文字層的卷（第2~4頁平均 <' + PER_PAGE_MIN + ' 字）：' + bad.length + ' 份\n');
  for (const b of bad.sort((a, c) => a.per - c.per))
    console.log('  ' + String(b.per).padStart(4) + ' 字/頁 | ' + String(b.pages).padStart(2) + ' 頁 | ' + b.f);
})().catch((e) => { console.error('ERR', e.stack.slice(0, 400)); process.exit(1); });
