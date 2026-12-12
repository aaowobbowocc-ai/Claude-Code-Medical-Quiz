#!/usr/bin/env node
/**
 * 「答案不同、而且選項與原卷對不起來」中題庫答案本身也錯的 7 題。
 * 這 7 題無法用通則判斷（fix-options-by-paper-when-answer-agrees.js 管得到的
 * 是答案內容一致那類），已逐題對考選部原卷與專業內容人工判定。
 *
 * 不可破壞性重跑：每題都帶 expect 指紋（現行答案字母 + 必須存在的壞痕跡），
 * 指紋不符就跳過，所以修好之後、或資料被別的流程改進過，重跑都不會蓋回去。
 * 選項文字一律執行時重抓原卷重新解析，不寫死。
 *
 * 用法: node scripts/fix-option-mismatch-verified.js [--apply]
 */
const fs = require('fs')
const BK = 'C:/Projects/examking/backend'
process.chdir(BK)
const { resolvePaper } = require(BK + '/scripts/lib/moex-paper-resolve')
const { paperQuestions } = require(BK + '/scripts/fill-civil-gaps')
const APPLY = process.argv.includes('--apply')
const FILE = e => (e === 'doctor1' ? 'questions.json' : `questions-${e}.json`)

// stem: 原卷題幹逐字（僅供題幹被截斷、碎片落在選項格的題使用）
const LEDGER = [
  { exam: 'customs', code: '108050', subject: '國文（測驗）', n: 1,
    was: 'C', to: 'A', mark: '痐僂', why: '樗櫟之才為自謙無用之材，配「足堪負重責大任」屬誤用；題庫 C 是壞字導致誤判' },
  { exam: 'pharma2', code: '100030', subject: '藥物治療', n: 66,
    was: 'A', to: 'D', mark: '8 歲以上，使用MDI 可不用spacer', keepOptions: true,
    why: '選項已與原卷相同（原卷 D 被下一題文字黏住），≥8 歲可正確操作 MDI 而不需 spacer' },
  { exam: 'police4', code: '111070', subject: '英文', n: 25,
    was: 'B', to: 'D', mark: 'impersonated', why: 'Uncle Tom\'s Cabin contributed to the start of the Civil War' },
  { exam: 'doctor1', code: '100140', subject: '醫學(二)', n: 19,
    was: 'B', to: 'D', mark: '－', why: '亨利氏彎管上行枝粗管管腔膜為 NKCC2（Na+-K+-2Cl−）同向運輸' },
  { exam: 'speech-therapist', code: '106110', subject: '溝通障礙總論', n: 34,
    was: 'B', to: 'A', mark: 'authentic assessment approach',
    stem: '就讀小學一年級小傑的母語並非學校教育環境使用的主流語言，班級導師希望語言治療師可以針對小傑的語言能力進行評估以了解小傑的課業學習能力。因此語言治療師決定採用真實評量方法（authentic assessment approach）評估小傑的語言能力，其中評估語言技巧的方式與內涵需要包括下列那些內容？①評估小傑一年級語文課程中所學習的詞彙內容 ②觀察小傑在家中常用的詞彙 ③評估小傑與同儕之間在閱讀技巧的差異性 ④訪談導師有關小傑與老師互動中所使用的語言技巧',
    why: '①②④ 皆為真實情境／課程本位資料，③ 是與同儕比較的常模式評量' },
  { exam: 'speech-therapist', code: '106110', subject: '溝通障礙總論', n: 61,
    was: 'A', to: 'C', mark: 'foreground questions',
    stem: '關於實證本位服務，常以PICO 來形成臨床問題，下列問題何者最符合PICO 的要求？①與疾病相關的知識性問題 ②與治療患者相關的特殊性問題 ③前景問題（foreground questions） ④背景問題（background questions）',
    why: 'PICO 針對特定患者的治療決策，屬特殊性問題與前景問題' },
  { exam: 'speech-therapist', code: '106110', subject: '溝通障礙總論', n: 80,
    was: 'D', to: 'B', mark: '①②③', why: '三管道中僅耳蝸管（scala media）含內淋巴液' },
  // 以下 6 題原卷解析損壞（選項被字型壓扁／短 run 反序／圖說滲入），
  // 題庫選項本身乾淨且順序正確，僅答案字母錯 → 只改答案，選項不動。
  { exam: 'audiologist', code: '103100', subject: '行為聽力學', n: 65,
    was: 'C', to: 'A', mark: 'CHARGE syndrome', keepOptions: true,
    why: 'CHARGE syndrome 的 H=Heart defects、E=Ear anomalies/deafness，先天性心臟病合併聽損；Apert 以顱縫早閉與併指為主' },
  { exam: 'audiologist', code: '104100', subject: '聽覺輔具原理與實務學', n: 12,
    was: 'B', to: 'C', mark: '16,000 Hz', keepOptions: true,
    why: 'Nyquist 定理：8,000 Hz 不失真需至少 16,000 Hz 取樣頻率' },
  { exam: 'audiologist', code: '104100', subject: '聽覺輔具原理與實務學', n: 25,
    was: 'D', to: 'B', mark: '20到30個', keepOptions: true,
    why: '耳掛型助聽器聲電分析頻率反應一般有 5 到 7 個共振尖峰；20 到 30 個不合理' },
  { exam: 'audiologist', code: '106110', subject: '聽覺輔具原理與實務學', n: 67,
    was: 'A', to: 'B', mark: '47', keepOptions: true,
    why: 'AI-DI 由 0 dB 換成 3 dB，SRTn 改善 3 dB，50-3=47 dB HL' },
  { exam: 'doctor2', code: '100030', subject: '醫學(六)', n: 39,
    was: 'C', to: 'B', mark: '尿道症候群', keepOptions: true,
    why: '初急尿 146 mL、強烈急尿 325 mL、容量 474 mL 均在正常範圍，為正常尿動力學' },
  { exam: 'doctor1', code: '104030', subject: '醫學(一)', n: 77,
    was: 'A', to: 'B', mark: '僅①③', keepOptions: true,
    why: '人類經誤食帶蟲跳蚤感染犬複殖器絛蟲；誤食蟲卵與生殖節片皆非感染途徑，故錯誤者為①③' },
  { exam: 'speech-therapist', code: '104100', subject: '構音與語暢障礙', n: 28,
    was: 'D', to: 'A', mark: '24', keepOptions: true,
    why: '①語音庫存表僅列出可發出的音、④可誘發性主要用於選治療標的與預後，較無法鑑別構音／音韻異常；②音素對比與③一致性才是鑑別依據' },
  /*
   * nursing 105090 #51：選項整組是錯的。原卷 PDF 文字層的圈號被字型
   * 壓成 ①①／①②（project_circled_option_collapse），所以解析器與前一輪
   * 都讀不出來；將該區塊渲染成圖目視後讀出
   *   (A)②③ (B)①④ (C)①⑤ (D)③④
   * 官方答案 B＝①④（①循環減弱、肊膚發紺、肢端變冷；④臉部肌肉鬆弛、希氏面容），
   * 與內容判斷一致（②臉部潮紅體溫上升、③心尖搏動較早消失、⑤聽覺最先消失皆誤）。
   */
  { exam: 'nursing', code: '105090', subject: '基本護理學與護理行政', n: 51,
    was: 'C', to: 'B', mark: '③④⑤',
    options: { A: '②③', B: '①④', C: '①⑤', D: '③④' },
    why: '原卷渲染目視讀出 (A)②③ (B)①④ (C)①⑤ (D)③④；官方 B＝①④ 與內容判斷相符' },
  /*
   * speech-therapist 105090 #5：選項整組被同卷 #6 的選項覆蓋（兩題答案都是 A，
   * 所以答案稽核看不見）。原卷第一個選項格被拆成兩個 run
   * （x=83「②①③」＋ x=116「④」），解析器把前半併進題幹、後半當成獨立格，
   * 整列右移，所以 rebuildOne 也修不回來 —— 依原卷版面座標人工判讀後給定。
   * ②cooing ①marginal babbling ③canonical babbling ④jargon 正是 SAEVD-R 的順序，
   * 與官方答案 A 相符。
   */
  { exam: 'speech-therapist', code: '105090', subject: '兒童語言障礙', n: 5,
    was: 'A', to: 'A', mark: '語域（register）',
    stem: '根據Stark Assessment of Early Vocal Development－Revised（SAEVD-R; Naathani, Ertmer, & Stark,2006），嬰兒的發聲發展順序為何？①marginal babbling ②cooing ③canonical babbling ④jargon',
    options: { A: '②①③④', B: '①②③④', C: '②③①④', D: '②④③①' },
    why: '選項被同卷 #6 覆蓋；依原卷版面座標還原，官方 A＝②①③④ 符合 SAEVD-R' },
  /*
   * tcm2 103030 中醫臨床醫學(四) #7：圖題，選項是圖上的 ①②③④ 標籤。
   * 原卷四格分別是單獨的 ① ② ③ ④（x=72 四行），題庫 D 却黏成「④①②③④」。
   * 通則的 fix-combo-option-tail-noise.js 截不出正確結果（會得到 ④①②③），故在此人工指定。
   * 答案 B 不變。
   */
  { exam: 'tcm2', code: '103030', subject: '中醫臨床醫學(四)', n: 7,
    was: 'B', to: 'B', mark: '④①②③④',
    options: { A: '①', B: '②', C: '③', D: '④' },
    why: '原卷四格是單獨的 ①②③④ 圖標籤，D 黏到其他三個' },
]

const nz = s => String(s == null ? '' : s).normalize('NFKC')
  .replace(/[\uE180-\uE1FF\uF000-\uF0FF]/g, '').replace(/\s+/g, '')

;(async () => {
  const banks = new Map(), parsedCache = new Map()
  const load = e => {
    if (!banks.has(e)) banks.set(e, JSON.parse(fs.readFileSync(FILE(e), 'utf8')))
    return banks.get(e)
  }
  let done = 0, skip = 0
  const changed = new Set()

  for (const L of LEDGER) {
    const tag = `${L.exam} ${L.code} ${L.subject} #${L.n}`
    const bank = load(L.exam)
    const arr = bank.questions || bank
    const items = arr.filter(q => String(q.exam_code) === L.code && q.subject === L.subject)
    const q = items.find(y => +y.number === +L.n)
    if (!q) { console.log(`SKIP ${tag} 找不到題目`); skip++; continue }
    // 指紋：答案字母必須還是壞的那個，且壞痕跡還在
    const blob = nz(q.question) + '\u0000' + Object.values(q.options || {}).map(nz).join('\u0000')
    if (String(q.answer) !== L.was || !blob.includes(nz(L.mark))) {
      console.log(`SKIP ${tag} 現況與指紋不符（答案=${q.answer}），不覆寫`); skip++; continue
    }

    let newOpts = null
    if (L.options) {
      // 原卷解析器也修不回來、但原卷版面座標已人工判讀過的題，直接給定選項
      newOpts = L.options
    } else if (!L.keepOptions) {
      const ck = L.exam + L.code + L.subject
      if (!parsedCache.has(ck)) {
        const p = await resolvePaper({ exam: L.exam, code: L.code, subject: L.subject, year: String(items[0].roc_year), items })
        if (!p) { console.log(`SKIP ${tag} 對不到官方卷`); skip++; continue }
        parsedCache.set(ck, await paperQuestions(L.code, p.c, p.s))
      }
      const o = parsedCache.get(ck).get(+L.n)
      const keys = Object.keys(q.options || {}).sort()
      if (!o || !o.options || Object.keys(o.options).sort().join('') !== keys.join('')) {
        console.log(`SKIP ${tag} 原卷選項解不出來`); skip++; continue
      }
      const pv = keys.map(k => String(o.options[k] || ''))
      if (pv.some(v => !nz(v)) || new Set(pv.map(nz)).size !== pv.length) {
        console.log(`SKIP ${tag} 原卷選項不乾淨`); skip++; continue
      }
      if (!keys.includes(L.to)) { console.log(`SKIP ${tag} 官方字母不在選項內`); skip++; continue }
      newOpts = {}
      keys.forEach((k, i) => { newOpts[k] = pv[i] })
    }

    console.log(`\nFIX ${tag}  答案 ${L.was} → ${L.to}`)
    console.log(`   理由: ${L.why}`)
    if (L.stem) console.log(`   題幹: ${String(q.question).replace(/\s+/g, ' ').slice(0, 40)} … → ${L.stem.slice(0, 40)} …（共 ${L.stem.length} 字）`)
    for (const k of Object.keys(newOpts || q.options || {})) {
      const b = String((q.options || {})[k] || '(空)').replace(/\s+/g, ' ').slice(0, 40)
      const nv = newOpts ? String(newOpts[k]).replace(/\s+/g, ' ').slice(0, 40) : b
      console.log(`   ${k}${nz(b) === nz(nv) ? ' = ' : ' → '}${b.padEnd(42)}${nz(b) === nz(nv) ? '' : nv}`)
    }
    if (APPLY) {
      if (L.stem) q.question = L.stem
      if (newOpts) q.options = newOpts
      q.answer = L.to
      changed.add(L.exam)
    }
    done++
  }

  if (APPLY) for (const e of changed) fs.writeFileSync(FILE(e), JSON.stringify(banks.get(e), null, 2) + '\n', 'utf8')
  console.log(`\n${APPLY ? '已修' : '可修'} ${done} 題；指紋不符或原卷不乾淨、不動 ${skip} 題${APPLY ? '' : '（dry-run）'}`)
})().catch(e => { console.error(e); process.exit(1) })
