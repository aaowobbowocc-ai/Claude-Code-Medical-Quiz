#!/usr/bin/env node
/**
 * 補「需要看圖卻沒圖」的題：從考選部試題 PDF 的該題區域裁圖。
 *
 * 判定用 lib/image-ref.js（單一來源，不要再自己寫 regex——盤點與補圖用不同
 * regex 曾造成「盤點說缺 75 題、補圖工具卻回報 0 個候選」）。
 *
 * 作法：用選項標記定位該題的 y 範圍，把該範圍內的頁面區塊轉成點陣圖裁下來。
 * 只裁「題幹與第一個選項之間」——圖一定在那裡；裁到選項會把答案一起截進去。
 *
 *   node scripts/extract-missing-figures.js [--exam rt] [--apply]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
// resolvePaper 配不到科目名稱時的退路（見下面 identifyPaper 那段註解）
const { identifyPaper } = require('./lib/moex-one-question-rebuild');
const { needsImage, figName } = require('./lib/image-ref');
const { mergeImageBlocks } = require('./lib/image-blocks');

const BK = path.join(__dirname, '..');
const IMG = path.join(BK, '..', 'frontend', 'public', 'question-images');
const APPLY = process.argv.includes('--apply');
const only = (process.argv.find(a => a.startsWith('--exam=')) || '').split('=')[1];
const MARK = { '': 'A', '': 'B', '': 'C', '': 'D' };

(async () => {
  const sharp = require('sharp');
  const mupdf = await import('mupdf');
  const files = fs.readdirSync(BK).filter(f => /^questions(-[a-z0-9-]*)?\.json$/.test(f));
  let made = 0, skip = 0, errs = 0;
  const why = {};
  /*
   * 只印次數查不出是哪幾題，每次有人回報「說有圖卻沒圖」都得重新插 log。
   * 除了「題幹沒提到圖」那個上萬筆的大宗之外，其餘原因一律留下 id，
   * 結尾一起印出來（各最多 40 筆，免得洗版）。
   */
  const whyIds = {};
  const note = (key, q, exam) => {
    why[key] = (why[key] || 0) + 1;
    if (key === '題幹沒提到圖、原卷也沒有嵌入圖片') return;
    (whyIds[key] = whyIds[key] || []).push(`${exam}:${q.id}(${q.exam_code} #${q.number})`);
  };
  for (const f of files) {
    const exam = f.replace('questions-', '').replace('questions.json', 'doctor1').replace('.json', '');
    if (only && exam !== only) continue;
    // 學測／分科不是考選部的卷，resolvePaper 一定找不到（會灌水成 237 筆「對不到官方卷」）。
    // 它們走 extract-ceec-figures.js。
    if (exam === 'gsat' || exam === 'ast') continue;
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions; if (!arr) continue;
    // 候選不再只看題幹文字。needsImage() 的 regex 漏掉第三種寫法了：
    //   rt 111100 #63「下列肺功能測量之流速體積曲線圖，何者顯示阻塞性通氣障礙？」
    //   —— 「下列」後面接的是「肺」不是「圖」，整串 token 一個都沒中
    //   （2026-11-02 使用者回報「題目中說有圖片，但是畫面沒有顯示出來」）。
    // 試過把 regex 加寬成「下列…圖，」，全站新增 23 筆**多半是誤報**
    //   （「編製的藍圖」是比喻、「下列何種狀況會影響病人之心電圖」不需要圖）；
    // 也試過「選項全是圈號①②③④」，6,483 筆，圈號其實指題幹裡列的項目。
    // 所以不加寬文字判準，改用直接證據：**原卷在題幹與第一個選項之間
    // 真的有一塊嵌入圖片**。下面 byImage 那條路就是這樣判的。
    // incomplete==='missing_image' 本來被排除，但那個旗標的意思正是「這題缺圖」——
    // 它才是最該補的一批。補到圖就把旗標清掉放回前端（下面有選項健全性檢查把關）。
    const targets = arr.filter(q => !(q.images && q.images.length) && !q.image_url && !q.option_images
      && !q.no_image_in_source && (!q.incomplete || q.incomplete === 'missing_image'));
    if (!targets.length) continue;
    const groups = {};
    for (const q of targets) { const k = q.exam_code + '|' + q.subject; (groups[k] = groups[k] || []).push(q); }
    let touched = false;
    for (const k of Object.keys(groups)) {
      const [code, ...rest] = k.split('|'); const subject = rest.join('|');
      const items = arr.filter(q => q.exam_code === code && q.subject === subject);
      let doc, p;
      try {
        p = await resolvePaper({ exam, code, subject, year: String(code).slice(0, 3), items });
        if (!p) {
          // resolvePaper 是拿科目名稱去配的，名稱對不上就**整卷靜默跳過**——
          // 聽力師 101110 電生理聽力學 80 題就是這樣整卷掉的，報表只寫
          // 「對不到官方卷 80」，看不出掉的是哪一卷。
          // 退一步改用命中率認卷：拿同一卷上健康題的題幹去打每個候選，
          // 命中最高而且 >= 0.6 的才算（跟 repair-moex-* 那幾支同一套）。
          const ip = await identifyPaper({ exam, code, subject, siblings: items, broken: groups[k] });
          if (ip && ip.hit >= 0.6) p = ip.c;
        }
        if (!p) { why['對不到官方卷'] = (why['對不到官方卷'] || 0) + groups[k].length; continue; }
        doc = mupdf.Document.openDocument(await fetchSheet('Q', code, p.c, p.s), 'application/pdf');
      } catch (e) { errs++; continue; }
      // 逐頁收行，記下每個題號與每個選項標記的位置
      const marks = [];
      // 嵌入圖片區塊。'preserve-images' 才會吐 type!=='text' 的 block。
      // 掃描檔要擋掉：整頁就是一張圖的話，每一題都會「有圖」。
      const figs = [];
      const si0ImageCount = {};   // 每頁「合併前」的圖塊數，XObject 退路要拿它核對
      const kill = o => { try { o && o.destroy && o.destroy(); } catch { /* 已經釋放過 */ } };
      for (let pg = 0; pg < doc.countPages(); pg++) {
        let pageObj = null, siObj = null;
        try {
          pageObj = doc.loadPage(pg);
          siObj = pageObj.toStructuredText('preserve-images');
          const si = JSON.parse(siObj.asJSON());
          // 頁面尺寸要從 getBounds() 拿。StructuredText 的 JSON **沒有 bbox 欄位**，
          // 本來寫 si.bbox 導致 pageArea 退成 1，於是每一頁都被判成掃描檔、
          // 圖片區塊整批被丟掉（找了一輪才發現是 fail-closed）。
          const bnd = pageObj.getBounds();           // [x0,y0,x1,y1]
          const pageArea = (bnd && bnd.length === 4) ? Math.abs((bnd[2] - bnd[0]) * (bnd[3] - bnd[1])) : 0;
          const blocks = (si.blocks || []).filter(b => b.type && b.type !== 'text' && b.bbox);
          // 掃描檔要擋掉，但尺寸拿不到時**不要**擋 —— 寧可多裁一張也不要整批靜默消失
          const scanned = pageArea > 0 && blocks.some(b => (b.bbox.w * b.bbox.h) > pageArea * 0.6);
          /*
           * ⚠️ 合併一定要在**尺寸過濾之前**（project_fragmented_figures 的教訓）。
           *   考選部常把一張圖存成一疊等寬橫條 —— pt 115020 #76 的義肢圖是
           *   18 條 h=22 的橫帶，先用「h<25 是小圖示」擋就會整張丟光，figs 變空的，
           *   於是退回「空白帶」那條路：下界踩在第一個選項那一行上，再加 4px 補白
           *   就壓進字裡，切出來的圖底部黏著選項 A 的字頂（使用者回報「無圖片」，
           *   實際上是整題被標成 no_image_in_source 從頭就沒補）。
           */
          if (!scanned) {
            si0ImageCount[pg] = blocks.length;
            const merged = mergeImageBlocks(blocks.map(b =>
              ({ x: b.bbox.x, y: b.bbox.y, w: b.bbox.w, h: b.bbox.h })));
            for (const b of merged) {
              if (b.w < 40 || b.h < 25) continue;        // 小圖示／印章
              figs.push({ pg, y: b.y, x: b.x, w: b.w, h: b.h });
            }
          }
        } catch { /* 這一頁抽不出圖，照舊走空白帶 */ }
        kill(siObj); kill(pageObj);
        // 有些卷的某一頁會讓 mupdf 在 new_stext_page_from_page 丟例外
        //（放射師 102 年某一卷實測）。沒有 try 的話整個 process 死掉，
        // 後面幾十卷全都不會跑 —— 跳過那一頁就好。
        let st, p2 = null, st2 = null;
        try {
          p2 = doc.loadPage(pg);
          st2 = p2.toStructuredText('preserve-whitespace');
          st = JSON.parse(st2.asJSON());
        } catch { kill(st2); kill(p2); continue; }
        kill(st2); kill(p2);
        for (const b of st.blocks || []) for (const l of b.lines || []) {
          const t = (l.text || '').normalize('NFC'); if (!t.trim()) continue;
          // 題號有兩種排法：獨立一行的「12」（公職卷），以及「9.」後面直接接題幹（醫事類）。
          // 只認前者會讓醫事類整批「定位不到題號」（實測 89 題）。
          const num = /^(\d{1,3})\s*$/.exec(t.trim()) || /^(\d{1,3})\s*[.、]/.exec(t.trim());
          if (num) marks.push({ pg, y: l.bbox.y, h: l.bbox.h, kind: 'num', n: +num[1], x: l.bbox.x });
          // 選項標記同樣有兩種：PUA 的 ⒶⒷⒸⒹ，與醫事類明示的「A.」
          else if (MARK[t[0]] || /^[A-D]\s*[.、]/.test(t.trim())) marks.push({ pg, y: l.bbox.y, h: l.bbox.h, kind: 'opt' });
          else marks.push({ pg, y: l.bbox.y, h: l.bbox.h, kind: 'text', len: t.trim().length });
        }
      }
      for (const q of groups[k]) {
        const n = +q.number;
        // 題號可能在別處也出現一次（表格裡的「20.」、頁碼）。所以不要只取第一個，
        // **取第一個「後面真的接得到選項」的**。原本寫 marks.find 會定位到假題號，
        // 於是整題被記成「找不到第一個選項」（dental2 105020 卷四 #20 實測）。
        const heads = marks.filter(m => m.kind === 'num' && m.n === n && m.x < 90);
        if (!heads.length) { skip++; note('定位不到題號', q, exam); continue; }
        let head = null, firstOpt = null, crossPage = false, syntheticOpt = false;
        for (const h of heads) {
          const same = marks.find(m => m.kind === 'opt' && m.pg === h.pg && m.y > h.y);
          if (same) { head = h; firstOpt = same; break; }
          /*
           * 有些卷的選項**完全沒有標記**：ⒶⒷⒸⒹ 是字型私用區的字，mupdf 直接丟掉，
           * 文字層只剩四行光禿禿的選項（公衛 110180 生統整卷都是這樣）。
           * 這時用「下一個題號之前的最後四行」當選項區 —— 一題一定是題幹 + 四個選項。
           */
          const nextNum = marks.find(m => m.kind === 'num' && m.pg === h.pg && m.y > h.y + 4);
          const body = marks.filter(m => m.pg === h.pg && m.y > h.y
            && (!nextNum || m.y < nextNum.y - 2) && m.kind === 'text').sort((a, b) => a.y - b.y);
          if (body.length >= 5) { head = h; firstOpt = body[body.length - 4]; break; }
          // 題幹排在頁尾、選項翻到次頁：圖就印在次頁頁首（題幹結尾與選項之間）。
          // 這種卷佔「找不到第一個選項」的大宗（全站 347 筆）。
          const onNext = marks.filter(m => m.pg === h.pg + 1).sort((a, b) => a.y - b.y);
          const fo = onNext.find(m => m.kind === 'opt');
          const otherNum = onNext.find(m => m.kind === 'num' && m.n !== n);
          if (fo && (!otherNum || otherNum.y > fo.y)) { head = h; firstOpt = fo; crossPage = true; break; }
        }
        /*
         * 最後一條退路：**整張卷的選項標記都讀不出來**（語言治療 101110 的選項是
         * 圈號①②③④，字型把它們壓成私用區的字，mupdf 多半只吐出空字串，
         * 四個選項又橫排在同一列），上面每一條都找不到「第一個選項」。
         * 這時用「下一個題號」當這一題的下界 —— 範圍還是這一題自己的，不會吃到別題。
         */
        if (!firstOpt) {
          for (const h of heads) {
            const nx = marks.filter(m => m.kind === 'num' && m.pg === h.pg && m.y > h.y + 4)
              .sort((a, b) => a.y - b.y)[0];
            // 同一頁的下一個題號；離太遠的多半是假題號（表格裡的數字）
            if (nx && nx.y - h.y < 300) { head = h; firstOpt = { pg: h.pg, y: nx.y, h: 0, kind: 'opt' }; syntheticOpt = true; break; }
          }
        }
        if (!firstOpt) { skip++; note('找不到第一個選項', q, exam); continue; }
        /*
         * 翻頁時這一段的起點是次頁頁首（頁眉會被下面的 between 逐行推掉）。
         * ⚠️ 但圖不一定跟著翻頁：題幹排在頁尾、圖**就接在題幹下面**、只有選項翻過去
         *   （醫師二階 112080 醫學(四) #46 的腦部 CT／MRI 在第 9 頁 y580，選項在第 10 頁）。
         *   所以翻頁時先看本頁題幹下面有沒有圖塊，有就用本頁。
         */
        let bandPg = crossPage ? head.pg + 1 : head.pg;
        let bandTop0 = crossPage ? 0 : head.y + (head.h || 12);
        if (crossPage && figs.some(g => g.pg === head.pg && g.y >= head.y)) {
          bandPg = head.pg;
          bandTop0 = head.y + (head.h || 12);
          firstOpt = { pg: head.pg, y: 1e6, h: 0, kind: 'opt' };   // 本頁沒有選項，下界放到頁尾
        }
        // 圖在「題幹與選項之間、沒有任何文字行的那一段空白」。
        // 不能直接裁 head→firstOpt：長題幹會被整段框起來變成一張多餘的文字圖
        // （lawyer1 105110 #44 實測，那題根本沒有圖）。
        const between = marks.filter(m => m.pg === bandPg && m.y > bandTop0 && m.y < firstOpt.y)
          .sort((a, b) => a.y - b.y);
        let band = null, prevBottom = bandTop0;
        for (const m of between) {
          if (m.y - prevBottom >= 40 && (!band || m.y - prevBottom > band.h)) band = { top: prevBottom, h: m.y - prevBottom };
          prevBottom = Math.max(prevBottom, m.y + (m.h || 12));
        }
        if (firstOpt.y - prevBottom >= 40 && (!band || firstOpt.y - prevBottom > band.h)) band = { top: prevBottom, h: firstOpt.y - prevBottom };

        /*
         * 向量圖（統計圖、殘差圖）裡的**座標標籤**本身就是文字行，
         * 一條一條把空白切碎，於是「最大空白帶」永遠不到 40pt，整題被判成「應無圖」
         * （公衛 110180 生統 #29 的殘差圖、#38 的 Kaplan-Meier 曲線）。
         * 題幹確實指名有圖、而且中間那些行全是**很短的標籤**時，
         * 就把那一串標籤的前後兩行之間整段當成圖。
         * ⚠️ 不能只在「找不到空白帶」時才做：標籤之間的縫隙常常剛好超過 40pt，
         *    上面那套會挑中圖**裡面**的一條縫（#29 實測挑到 98pt 的一段，圖只剩一半）。
         *    所以兩種都算，取高的那個。
         */
        {
          // 找「最長的一串短行」——那就是圖裡的座標標籤。
          // 框的上下界取這串的前後兩行，而不是一路切到第一個選項：
          // 圖的下方通常還有一句「下列敘述何者錯誤？」，那是題幹不是圖。
          // 座標軸標籤："Residuals" 就有 9 個字；而「2」「140」這種刻度**會被當成題號**
          // （題號的 regex 就是「整行只有數字」），所以縮排過的題號也要算進來。
          const isShort = m => (m.kind === 'text' && (m.len || 99) <= 10)
            || (m.kind === 'num' && m.x >= 90);
          let best = null, i = 0;
          while (i < between.length) {
            if (!isShort(between[i])) { i++; continue; }
            let j = i;
            while (j + 1 < between.length && isShort(between[j + 1])) j++;
            if (!best || j - i > best.j - best.i) best = { i, j };
            i = j + 1;
          }
          if (best && best.j - best.i + 1 >= 2) {
            const prev = between[best.i - 1];
            const nextLine = between[best.j + 1];
            const top = prev ? prev.y + (prev.h || 12) : bandTop0;
            const bot = nextLine ? nextLine.y : firstOpt.y;
            if (bot - top >= 60 && (!band || bot - top > band.h)) band = { top, h: bot - top };
          }
        }

        // 直接證據優先：題幹與第一個選項之間真的有嵌入圖片，就照它的 bbox 裁。
        // 比空白帶準 —— 空白帶會把長題幹整段框起來變成一張多餘的文字圖
        // （lawyer1 105110 #44 實測，那題根本沒有圖）。
        const inBand = figs.filter(g => g.pg === bandPg
          && g.y >= bandTop0 - 2 && g.y + g.h <= firstOpt.y + 2);
        let byImage = false;
        if (inBand.length) {
          const top = Math.min(...inBand.map(g => g.y));
          const bot = Math.max(...inBand.map(g => g.y + g.h));
          band = { top, h: bot - top };
          byImage = true;
        }
        /*
         * 題組的圖印在**情境段裡**，也就是第一小題的題號**上面**：
         *   「情況：下圖為舌外肌簡圖。請回答下列第75 題至第80 題。」
         *   <圖>
         *   75. 何者為舌骨舌肌？
         * 只看 head→firstOpt 的話，整個題組一張圖都補不到。
         * 題幹帶【題組情境】時，往上找到前一個題號為止。
         */
        if (!byImage && /^【題組情境】/.test(String(q.question || ''))) {
          /*
           * ⚠️ 第二小題之後，「往上找到前一個題號」會停在**同組的上一小題**，
           *   圖在更上面的情境段裡 → 整組只有第一小題補得到圖。而第一小題只要標過
           *   incomplete 就被排除在候選外，於是整組一張都補不到
           *   （聽語 101110 基礎言語科學 #75-80 的舌外肌簡圖就是這樣漏掉的）。
           *   情境段通常寫明範圍「請回答下列第 75 題至第 80 題」——拿範圍的第一題當錨點。
           */
          const rng = String(q.question).match(/第\s*(\d{1,3})\s*題\s*(?:至|到|[-~～])\s*第?\s*(\d{1,3})\s*題/);
          let anchor = head;
          if (rng) {
            const a0 = +rng[1], b0 = +rng[2];
            if (a0 <= q.number && q.number <= b0 && b0 - a0 <= 8) {
              const h0 = marks.filter(m => m.kind === 'num' && m.n === a0 && m.x < 90
                && (m.pg < head.pg || (m.pg === head.pg && m.y <= head.y)))
                .sort((x, y) => y.pg - x.pg || y.y - x.y)[0];
              if (h0) anchor = h0;
            }
          }
          const prevHead = marks.filter(m => m.kind === 'num' && m.pg === anchor.pg
            && m.y < anchor.y - 5 && m.x < 90).sort((a, b) => b.y - a.y)[0];
          const topLimit = prevHead ? prevHead.y : 0;
          const above = figs.filter(g => g.pg === anchor.pg && g.y >= topLimit && g.y + g.h <= anchor.y + 4);
          if (above.length) {
            // 錨點是整頁第一題時 topLimit 退成 0，上面可能還躺著**前一個題組**的圖。
            // 只取離錨點最近的那一叢（相鄰 30pt 內算同一叢）。
            above.sort((a, b) => b.y - a.y);
            const cluster = [above[0]];
            for (let i = 1; i < above.length; i++) {
              const topNow = Math.min(...cluster.map(g => g.y));
              if (topNow - (above[i].y + above[i].h) <= 30) cluster.push(above[i]); else break;
            }
            const top = Math.min(...cluster.map(g => g.y));
            const bot = Math.max(...cluster.map(g => g.y + g.h));
            band = { top, h: bot - top };
            bandPg = anchor.pg;
            byImage = true;
          }
        }
        // 沒有嵌入圖片時才退回空白帶，而且只在題幹文字真的提到圖的時候 ——
        // 考選部有很多圖是向量繪製的，不會變成 image block，那些只能靠空白帶。
        if (!byImage && !needsImage(q)) { skip++; note('題幹沒提到圖、原卷也沒有嵌入圖片', q, exam); continue; }
        // 下界是「下一個題號」推出來的（整卷讀不到選項標記）時，空白帶那條路不能用 ——
        // 範圍裡整片都是選項文字，裁出來會是一塊字（呼吸 114090 #59 實測裁出別題的選項）。
        if (!byImage && syntheticOpt) { skip++; note('沒有選項標記、只好靠圖塊，但這題沒有圖塊', q, exam); continue; }
        if (!band) { skip++; note('題幹與選項間沒有空白帶(應無圖)', q, exam); continue; }
        /*
         * 最後一道防呆：框裡面不能有一整片文字。
         * 掃描卷的「圖片區塊」有時就是一整段**排版過的文字**（呼吸 114090 #59 的
         * 框裡印的是別題的選項與題幹），scanned 那條只擋整頁大小的，擋不到它。
         * 真的圖頂多幾行標籤，不會有四行以上的長句。
         */
        {
          const inBox = marks.filter(m => m.pg === bandPg
            && m.y >= band.top - 2 && m.y <= band.top + band.h + 2);
          // 框裡有**別題的題號**或一整排選項標記 → 那是一段排版過的文字，不是圖。
          // （呼吸 114090 #59 框出來的是第 62、63 題的題幹與 A./B./C./D.）
          const numsIn = inBox.filter(m => m.kind === 'num' && m.x < 90 && m.n !== n).length;
          const optsIn = inBox.filter(m => m.kind === 'opt').length;
          if (numsIn >= 2 || optsIn >= 3) { skip++; note('框裡是別題的文字(不是圖)', q, exam); continue; }
        }
        const name = figName(exam, code, p && p.s, n);
        /*
         * 圖比頁面還寬時，**渲染出來的那一份是被頁面邊界裁掉的**。
         * 放射師 115020 核醫 #63 的甲狀腺掃描圖塊 x=45 w=687，而頁面只有 595pt ——
         * 第四格「丁」整個在紙外，而正解就是丁，使用者看不到答案。
         * 放寬 CropBox／平移矩陣都救不回來（mupdf 在解內容時就裁掉了），
         * 但**原始的 image XObject 本身是完整的**（955px 寬，四格都在）。
         * 所以這種情況改成直接把 XObject 疊起來，不走頁面渲染。
         *
         * 只在三個條件同時成立時才走這條路，免得把別題的圖疊進來：
         *   1. 這一題的框真的超出頁面右緣
         *   2. 整頁的 image XObject 數量 == 框裡的圖塊數量（= 這頁只有這張圖）
         *   3. 所有 XObject 等寬（橫條切片的特徵）
         */
        let overflowBuf = null;
        if (APPLY && byImage) {
          try {
            const pageW = doc.loadPage(bandPg).getBounds()[2];
            const wide = inBand.some(g => g.x + g.w > pageW + 2);
            if (wide) {
              const pgo = doc.loadPage(bandPg).getObject();
              const xo = pgo.get('Resources') && pgo.get('Resources').get('XObject');
              const names = [];
              if (xo) xo.forEach((v, kk) => { if (String(v.get('Subtype')) === '/Image') names.push(kk); });
              names.sort((a, b) => (parseInt(a.replace(/\D/g, ''), 10) || 0) - (parseInt(b.replace(/\D/g, ''), 10) || 0));
              const strips = (si0ImageCount[bandPg] || 0);
              if (names.length && names.length === strips) {
                const parts = [];
                for (const nm of names) {
                  const im = doc.loadImage(xo.get(nm));
                  const b64 = Buffer.from(im.toPixmap().asPNG());
                  parts.push({ buf: b64, m: await sharp(b64).metadata() });
                }
                const widths = new Set(parts.map(x => x.m.width));
                if (widths.size === 1) {
                  const W = parts[0].m.width, H = parts.reduce((a, x) => a + x.m.height, 0);
                  const comp = []; let yAcc = 0;
                  for (const x of parts) { comp.push({ input: x.buf, left: 0, top: yAcc }); yAcc += x.m.height; }
                  overflowBuf = await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
                    .composite(comp).png().toBuffer();
                  console.log(`  ↳ ${exam} #${n}: 圖超出頁面右緣，改用原始 XObject 疊圖（${names.length} 條，${W}x${H}）`);
                }
              }
            }
          } catch (e) { overflowBuf = null; }
        }
        if (APPLY && overflowBuf) {
          let out = sharp(overflowBuf);
          try { out = sharp(await sharp(overflowBuf).trim({ threshold: 12 }).toBuffer()); } catch (_) {}
          await out.webp({ quality: 88 }).toFile(path.join(IMG, name));
          q.images = [`/question-images/${name}`];
          if (q.incomplete === 'missing_image') {
            const vals = ['A', 'B', 'C', 'D'].map(key =>
              String((q.options || {})[key] == null ? '' : q.options[key]).replace(/\s+/g, ''));
            if (vals.every(Boolean) && new Set(vals).size === 4) delete q.incomplete;
          }
          touched = true; made++;
          continue;
        }
        if (APPLY) {
          try {
            const page = doc.loadPage(bandPg);
            const pm = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true);
            const png = Buffer.from(pm.asPNG());
            const meta = await sharp(png).metadata();
            const top = Math.max(0, Math.round(band.top * 2) - 4);
            /*
             * 下界的補白要看這個 band 怎麼來的。byImage 的下界是圖塊本身的底，
             * 多留 4px 是對的；但「空白帶」的下界**就是第一個選項那一行的頂端**，
             * 再往下加 4px 一定壓進字裡（pt 115020 #76 實測：選項的墨從 px894 開始，
             * 下界卻算到 896）。那條路改成往回收 2px。
             */
            const bot = Math.min(meta.height, Math.round((band.top + band.h) * 2) + (byImage ? 4 : -2));
            if (bot - top < 40) { skip++; continue; }
            // 先平裁不 trim，再看統計。近乎全白的區塊直接 .trim() 會拋
            // 「extract_area: bad extract area」——看起來像座標算錯，其實是
            // trim 把整張都當邊框裁掉了（這個坑記在 memory 裡）。
            const base = sharp(png).extract({ left: 0, top, width: meta.width, height: bot - top });
            const buf = await base.png().toBuffer();
            const st2 = await sharp(buf).stats();
            const dark = st2.channels.some(c => c.min < 200);   // 有明顯深色 = 真的有圖
            if (!dark) { skip++; note('該區塊是空白(原卷本來就沒圖)', q, exam); continue; }
            let out = sharp(buf);
            try { out = sharp(await sharp(buf).trim({ threshold: 12 }).toBuffer()); }
            catch (_) { out = sharp(buf); }                      // trim 失敗就用未裁邊的
            await out.webp({ quality: 88 }).toFile(path.join(IMG, name));
            q.images = [`/question-images/${name}`];
            // 補上圖不等於修好這一題。清掉 missing_image 會把題目放回前端，
            // 要是選項本身是壞的（空的、四個重複），使用者立刻看到「選項重複」。
            // 郵局內勤 111 企管 #2 就是這樣放出去的，所以這裡先驗選項。
            if (q.incomplete === 'missing_image') {
              const vals = ['A', 'B', 'C', 'D'].map(key =>
                String((q.options || {})[key] == null ? '' : q.options[key]).replace(/\s+/g, ''));
              if (vals.every(Boolean) && new Set(vals).size === 4) delete q.incomplete;
              else q.incomplete = 'broken_options';
            }
            touched = true;
          } catch (e) {
            skip++; const key = '裁圖失敗:' + String(e.message).slice(0, 30);
            note(key, q, exam); continue;
          }
        }
        if (process.env.FIG_DEBUG) console.log(`  + ${exam} ${code} ${subject} #${n} p${bandPg}`
          + `${crossPage ? ' 翻頁' : ''} ${byImage ? '嵌圖' : '空白帶'} top=${Math.round(band.top)} h=${Math.round(band.h)}`);
        made++;
      }
      // 一份卷用完就釋放。mupdf 是 WASM，記憶體不會自己回收 ——
      // 放射師 192 卷跑到一半 openDocument 就開始丟例外（「71 卷失敗」其實是堆積爆了，
      // 不是考選部擋下載）。
      kill(doc);
    }
    if (APPLY && touched) fs.writeFileSync(path.join(BK, f), JSON.stringify(j, null, 2), 'utf8');
  }
  console.log(`${APPLY ? '已產生' : '可產生'} ${made} 張圖｜跳過 ${skip}${errs ? `｜⚠️ ${errs} 卷失敗` : ''}`);
  if (Object.keys(why).length) console.log('跳過原因:', JSON.stringify(why, null, 1));
  for (const [k, ids] of Object.entries(whyIds)) {
    console.log(`  ${k}: ${ids.slice(0, 40).join(' ')}${ids.length > 40 ? ` …共 ${ids.length} 題` : ''}`);
  }
})().catch(e => { console.error(e.stack); process.exit(1); });
