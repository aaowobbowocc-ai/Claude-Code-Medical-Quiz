/**
 * 經濟部國營事業聯招 試題解答 PDF 解析器
 *
 * 台電官網的「試題解答」PDF = 試題 + 內嵌答案。每題前綴 [X]（X=答案字母），
 * 例如 `[D] 1. 題目...` 或 `[A或D] 2. ...`（爭議題/送分）。
 * 選項格式為 `(A)...(B)...(C)...(D)...`，可同行或跨行。
 * 克漏字／閱讀測驗的題組共用一段文章 → 以 case_context 帶入。
 */

const stripPUA = s => typeof s === 'string' ? s.replace(/[-]/g, '') : s

function clean(s) {
  return stripPUA(String(s || ''))
    .replace(/\s+/g, ' ')
    .trim()
}

// 移除頁首頁尾、章節標題等雜訊行（保留空行結構，供題組文章偵測用）
function stripNoise(text) {
  return text.replace(/\r\n?/g, '\n').split('\n').map(line => {
    const t = line.trim()
    if (/第\s*\d+\s*頁/.test(t)) return ''                       // 頁首/頁尾（含科目名頁首）
    if (/【請翻頁繼續作答】|【請接背面】|【背面尚有試題】/.test(t)) return ''
    if (/^經濟部所屬事業機構/.test(t)) return ''
    if (/^[一二三四五六七八九十]+、\s*(字彙|文法|慣用語|克漏字|閱讀測驗|綜合測驗)/.test(t)) return ''
    if (/^[壹貳參肆伍]+、/.test(t)) return ''
    return line
  }).join('\n')
}

// 解讀 [X] 標記內容 → { answer, disputed }
function interpretMarker(raw) {
  const letters = (raw.match(/[A-D]/g) || [])
  const hasGive = /送分|給分|一律/.test(raw)
  if (letters.length === 0) {
    return hasGive ? { answer: null, disputed: true } : null   // 非答案標記
  }
  /*
   * 多答案的爭議題要把字母**全部**留下來（「A或D」→「A,D」）。
   * 只留第一個的話題庫會宣告只有 A 是正解，選 D 的人被判錯 ——
   * 前端的 isAnswerCorrect 看到「A,D」才會兩個都給分。見 feedback_official_corrections。
   */
  if (letters.length > 1) {
    return { answer: [...new Set(letters)].sort().join(','), disputed: true }
  }
  if (hasGive || /或|、|，|,/.test(raw)) {
    return { answer: letters[0], disputed: true }
  }
  return { answer: letters[0], disputed: false }
}

// 從題塊文字切出 stem + 4 選項 + trailing（題組文章會落在 trailing）
function splitOptions(block) {
  // 找出最後一組成立的 (A)..(B)..(C)..(D)
  const aPos = []
  let re = /\(A\)/g, m
  while ((m = re.exec(block)) !== null) aPos.push(m.index)
  for (let i = aPos.length - 1; i >= 0; i--) {
    const ia = aPos[i]
    const ib = block.indexOf('(B)', ia + 3)
    if (ib < 0) continue
    const ic = block.indexOf('(C)', ib + 3)
    if (ic < 0) continue
    const id = block.indexOf('(D)', ic + 3)
    if (id < 0) continue
    const stem = block.slice(0, ia)
    let dRegion = block.slice(id + 3)
    /*
     * 選項 D 的收手位置：空行，**或**下一個大段的段標題／翻頁提示。
     * 只看空行的話，段標題緊接在 D 下一行（中間沒有空行）時，D 會把整段
     * 克漏字文章吃進去 —— 共用題庫英文 103 #30 的 D 變成
     * 「vulnerably 二、克漏字 The internship—a spell of…」。
     * 收在段標題也讓 trailing 剛好是那段文章，題組的 case_context 才接得到。
     */
    const SECTION = /\n[ \t]*(?:[一二三四五六七八九十]\s*、|【[^】]{2,12}】|共同科目)/
    const stops = [dRegion.search(/\n[ \t]*\n/), dRegion.search(SECTION)].filter((x) => x >= 0)
    const blankIdx = stops.length ? Math.min(...stops) : -1
    let optD = dRegion, trailing = ''
    if (blankIdx >= 0) {
      optD = dRegion.slice(0, blankIdx)
      trailing = dRegion.slice(blankIdx).trim()
    }
    return {
      stem,
      options: {
        A: clean(block.slice(ia + 3, ib)),
        B: clean(block.slice(ib + 3, ic)),
        C: clean(block.slice(ic + 3, id)),
        D: clean(optD),
      },
      trailing,
    }
  }
  return null
}

/**
 * 解析一份「試題解答」PDF 文字 → 題目陣列
 * @returns {Array<{number,question,options,answer,disputed,case_context}>}
 */
function parseTaipowerPdf(text) {
  const body = stripNoise(text)

  /*
   * 標記：[答案] 題號.   標記內容（如「本題\n送分」）與題號間可跨行；
   * 題號後的句點為選填（103 年起部分卷題號無句點）。
   *
   * ⚠️ 題號自己也會**跨行**：兩位數的題號有時一位一行。
   *     [C]      2
   *     4__________ I reached the front porch when it started pouring.
   * 用 \d{1,3} 只讀到「2」，接不上 prev=23 於是整個標記被丟掉 ——
   * 然後 #24 的題幹與選項被併進 #23 的題塊，splitOptions 取最後一組
   * (A)~(D)，結果 **#24 的題目配上 #23 的答案**存進題庫
   * （共用題庫英文 103 #24、#39 就是這樣答案變成 B）。整題沒有任何外顯症狀。
   *
   * 所以數字之間允許夾空白，再用「接不接得上」決定吃幾位數：
   * 先試三位、再兩位、再一位，第一個接得上的才算。接不上一律丟掉
   * （維持原本的防誤判行為）。
   */
  /*
   * 標記大多長成「[A]」「[一律\n送分]」，但送分那種有時**沒有方括號**，
   * 自己一行寫「一律給分」（共同科目英文 104 #15）。認不出來的話那一題
   * 的題幹與選項會被併進前一題，而前一題還留著自己的答案。
   * 誤判的風險由下面「題號接不接得上」擋住。
   */
  const markerRe = /\[([^\]]{1,24})\]|((?:一律|本題)\s*[送給]\s*分)/g
  const markers = []
  let m, prev = 0
  while ((m = markerRe.exec(body)) !== null) {
    const info = interpretMarker(m[1] !== undefined ? m[1] : m[2])
    if (!info) continue                              // 非答案標記，跳過
    let i = m.index + m[0].length
    while (i < body.length && /\s/.test(body[i])) i++
    const digits = []
    for (let j = i; j < body.length && digits.length < 3; j++) {
      if (/[0-9]/.test(body[j])) { digits.push({ c: body[j], end: j + 1 }); continue }
      if (/\s/.test(body[j]) && digits.length) continue
      break
    }
    let num = null, contentStart = null
    for (let take = digits.length; take >= 1; take--) {
      const cand = parseInt(digits.slice(0, take).map((x) => x.c).join(''), 10)
      if (cand === prev + 1 || (prev === 0 && cand === 1) || (cand > prev && cand <= prev + 3)) {
        num = cand; contentStart = digits[take - 1].end; break
      }
    }
    if (num === null) continue                       // 題號不連續 → 視為誤判
    const punct = /^\s*[.．、]/.exec(body.slice(contentStart, contentStart + 4))
    if (punct) contentStart += punct[0].length
    markers.push({ num, info, contentStart, markerStart: m.index })
    prev = num
  }

  /*
   * 原卷每題的 [答案] 前面還印著一個左邊欄的數字（答案卡的劃記列號），
   * 每題遞增 3、到頂繞回來（…21, 24, 1, 4…，模 26）：
   *
   *      7 [B] 11. 依政府採購法第65條規定，得標廠商應自行履行勞務契約，下列何者正確？
   *    (A)得轉包、不得分包  (B)不得轉包、得分包
   *    (C)不得轉包、不得分包 (D)得轉包、得分包
   *     10 [B] 12. 公開招標廢標後大幅修改招標文件後再行辦理招標，必須多少家以上廠商投標始得開標？
   *    (A) 1家 (B) 3家 (C)由機關決定 (D)視招標文件之規定
   *     13 [D] 13. 機關辦理採購…
   *
   * 題塊原本切在下一個「[」的位置，那個數字於是留在**前一題**的尾巴，
   * 黏成「(D)視招標文件之規定 13」。全站 378 個選項中了，
   * 而且最後一格常常就是正解（84 個）。切點要往前退過那個數字。
   *
   * 兩道防呆：
   *   · **整卷判定**。103／106 資訊、112 企管那幾年沒有這一欄（「[C]」自己佔一行），
   *     那種卷一個都不能動 —— 不然會把選項尾巴的上下標當成邊欄數字削掉
   *     （state-it「(D) (1100111.011) 2」是 (1100111.011)₂、「(D) 1×10 8」是 1×10⁸）。
   *   · **要接得上前後那一個**（模 26 遞增 3）。某一題漏印邊欄數字時，
   *     抓到的會是那一格自己的尾數，接不上就不要退。
   */
  /*
   * 邊欄數字兩位數的時候會**直排**（一位一行），抽出來就是「4
8」。
   * 只收「結尾連續的數字」會只抓到最後那個 8，於是前面那個 4 留在選項尾巴
   * （人資 109 #5 的 D 變成「明星 1」、題庫那邊更早的解析留下「明星 18」）。
   * 所以數字之間允許夾空白，再把空白去掉還原成一個數。
   */
  // 劃記列號最多兩位（答案卡列數 ≤ 50）。允許夾空白之後若還收三位，
  // 會把選項尾巴的真數字一起吃掉（資訊「1010100110.110 16」被削成「…110.11」）。
  const marginRe = /((?:\d\s*){1,2})$/;
  const margins = markers.map((mk) => {
    const g = marginRe.exec(body.slice(0, mk.markerStart));
    if (!g) return null;
    const digits = g[1].replace(/\s+/g, '');
    if (!digits) return null;
    return { val: +digits, at: mk.markerStart - g[0].length };
  });
  const fits = (a, b) => !!a && !!b && ((b.val - a.val - 3) % 26 + 26) % 26 === 0;
  const chained = margins.map((cur, i) => !!cur
    && (fits(margins[i - 1], cur) || fits(cur, margins[i + 1])));
  // 整卷判定要看**接得上序列的比例**，不是「有抓到數字的比例」。
  // 沒有這一欄的卷照樣會零星抓到東西（103 資訊 40 題抓到 9 個、
  // 106 資訊科目C 抓到「900」「0」），但一個都接不上 3 的等差。
  const n = markers.length;
  const hasMarginCol = n >= 10 && chained.filter(Boolean).length / n >= 0.7;
  const useMargin = chained.map((ok) => hasMarginCol && ok);

  const questions = []
  let pendingPassage = null
  for (let i = 0; i < markers.length; i++) {
    const mk = markers[i]
    const nextEnd = i + 1 < markers.length
      ? (useMargin[i + 1] ? margins[i + 1].at : markers[i + 1].markerStart)
      : body.length;
    const block = body.slice(mk.contentStart, nextEnd);
    const split = splitOptions(block);
    if (!split) continue

    const optCount = Object.values(split.options).filter(Boolean).length
    if (optCount < 4 || !split.options.A) continue   // 殘缺題跳過

    let stem = clean(split.stem)
    const caseCtx = pendingPassage
    if (!stem && caseCtx) stem = `依據上文，選出第 ${mk.num} 題最適當的答案。`

    questions.push({
      number: mk.num,
      question: stem,
      options: split.options,
      answer: mk.info.answer,                 // 純送分（PDF 無答案字母）時為 null
      disputed: mk.info.disputed || undefined,
      case_context: caseCtx || undefined,
    })

    // trailing（長度足夠）→ 視為下一題組的共用文章
    if (split.trailing && clean(split.trailing).length > 50) {
      pendingPassage = clean(split.trailing)
    }
  }

  return questions
}

module.exports = { parseTaipowerPdf, clean }
