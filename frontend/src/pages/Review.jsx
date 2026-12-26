import React, { useState } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useExplain } from '../hooks/useAI'
import { ExplainPanel } from '../components/AIPanel'
import SmartBanner from '../components/SmartBanner'
import { useBookmarks } from '../hooks/useBookmarks'
import { getSubjectColor } from '../utils/subjectColors'
import QuestionImages from '../components/QuestionImages'
import HazardVideo from '../components/HazardVideo'
import OptionContent from '../components/OptionContent'
import CommentSection, { questionCommentTarget } from '../components/CommentSection'
import { useAccuracyStore } from '../store/accuracyStore'
import { isOptionCorrect, isMultiSelect, answerLetters } from '../utils/scoring'
import { usePlayerStore } from '../store/gameStore'
import { getNote, setNote } from '../lib/questionNotes'

/* ── Single question review card ───────────────────────────── */
function ReviewCard({ q, index }) {
  const [open, setOpen] = useState(!q.correct)  // auto-open wrong ones
  const [explainReq, setExplainReq] = useState(false)
  const [showFolderPick, setShowFolderPick] = useState(false)
  const [copied, setCopied] = useState(false)
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNoteState] = useState(() => getNote(q))   // 個人筆記（回饋 胖呆）
  // 複製題目（回饋：想貼去搜尋）— 題幹 + 四選項 + 答案
  const copyQuestion = () => {
    const opts = Object.entries(q.options || {}).map(([k, v]) => `(${k}) ${v}`).join('\n')
    const text = `${q.question}\n${opts}${q.answer ? `\n答案：${q.answer}` : ''}`
    try {
      navigator.clipboard.writeText(text)
    } catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select()
      try { document.execCommand('copy') } catch {}; document.body.removeChild(ta)
    }
    setCopied(true); setTimeout(() => setCopied(false), 1500)
  }
  const { isBookmarked, getFolder, folders, addToFolder, removeBookmark, getFolderQuestions, MAX_PER_FOLDER } = useBookmarks()
  const bookmarked = isBookmarked(q)
  const { text: explainText, loading: explainLoading, limitHit, notEnoughCoins, error: explainError, explain, remaining, cost: explainCost, meta: explainMeta, vote: explainVote } = useExplain()

  const answerColor = '#10B981'   // green for correct
  const wrongColor  = '#EF4444'   // red for wrong

  return (
    <div className={`bg-white rounded-2xl shadow-sm border overflow-hidden
      ${q.correct ? 'border-green-100' : 'border-red-100'}`}>
      {/* Header */}
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        <span className={`text-xs font-bold px-2 py-0.5 rounded-full text-white`}
              style={{ background: q.correct ? answerColor : wrongColor }}>
          {q.correct ? '✓ 答對' : '✗ 答錯'}
        </span>
        <span className="text-xs text-gray-400">第 {index + 1} 題</span>
        {q.flagged && (
          <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">🚩 不確定</span>
        )}
        {q.subject_name && (
          <span className="text-xs font-semibold text-white px-1.5 py-0.5 rounded-full"
                style={{ background: getSubjectColor(q.subject_name) }}>
            {q.subject_name}
          </span>
        )}
        {q.roc_year && (
          <span className="text-xs font-semibold text-gray-500 bg-gray-100 px-1.5 py-0.5 rounded-full">
            {q.roc_year}{q.session ? `(${q.exam_type === 'special_high' ? '特' : q.session === '第一次' ? '一' : '二'})` : ''}{q.number ? `-${q.number}` : ''}
          </span>
        )}
        <span className="flex-1" />
        <button onClick={() => setNoteOpen(o => !o)}
                className={`text-sm mr-1 ${note ? '' : 'opacity-60'}`}
                title={note ? '已有筆記' : '新增個人筆記'}>
          {note ? '📝' : '📄'}
        </button>
        <button onClick={() => bookmarked ? removeBookmark(q) : setShowFolderPick(!showFolderPick)}
                className="text-sm mr-1" title={bookmarked ? `已收藏（${getFolder(q)}）` : '收藏題目'}>
          {bookmarked ? '⭐' : '☆'}
        </button>
        <button onClick={() => setOpen(o => !o)}
                className="text-xs text-gray-400 flex items-center gap-0.5">
          {open ? '收起' : '展開'}
          <span className={`transition-transform ${open ? 'rotate-180' : ''}`}>▾</span>
        </button>
      </div>

      {noteOpen && (
        <div className="px-4 pb-2">
          <textarea
            value={note}
            onChange={e => setNoteState(e.target.value)}
            onBlur={() => setNote(q, note)}
            placeholder="寫下訂正重點、易錯陷阱或複習心得…（僅自己可見，本機儲存）"
            rows={3}
            className="w-full text-sm rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 leading-relaxed focus:outline-none focus:border-orange-300 resize-y" />
          <p className="text-[11px] text-gray-400 mt-0.5 px-1">📝 個人筆記僅存在此裝置、僅你可見</p>
        </div>
      )}

      {showFolderPick && !bookmarked && (
        <div className="px-4 pb-2 flex gap-2">
          {folders.map(f => {
            const count = getFolderQuestions(f).length
            const full = count >= MAX_PER_FOLDER
            return (
              <button key={f} onClick={() => { if (!full) { addToFolder(q, f); setShowFolderPick(false) } }}
                disabled={full}
                className={`flex-1 text-xs font-bold py-2 rounded-xl border active:scale-95 transition-all ${full ? 'bg-gray-50 text-gray-300 border-gray-100' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
                ⭐ {f} ({count}/{MAX_PER_FOLDER})
              </button>
            )
          })}
        </div>
      )}

      {/* Question text */}
      <div className="px-4 pb-3">
        {q.case_context && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 mb-2">
            <span className="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full mb-1.5 inline-block">案例</span>
            <p className="text-sm text-gray-700 leading-relaxed">{q.case_context}</p>
          </div>
        )}
        <div className="flex items-start gap-2">
          <p className="text-sm text-gray-800 leading-relaxed flex-1">{q.question}</p>
          <button onClick={copyQuestion} title="複製題目"
                  className={`shrink-0 text-xs font-semibold px-2 py-1 rounded-lg border active:scale-95 transition-all ${copied ? 'bg-green-100 text-green-700 border-green-300' : 'bg-gray-50 text-gray-500 border-gray-200'}`}>
            {copied ? '✓ 已複製' : '📋 複製'}
          </button>
        </div>
        <QuestionImages images={q.images} imageUrl={q.image_url} incomplete={q.incomplete} />
        <HazardVideo src={q.video_url} sourceUrl={q.source_url} />
      </div>

      {/* Options + answer — collapsible */}
      {open && (
        <div className="px-4 pb-4 flex flex-col gap-1.5 border-t border-gray-50">
          {Object.entries(q.options).map(([letter, text]) => {
            const isCorrect  = isOptionCorrect(letter, q.answer)
            const isMyWrong  = answerLetters(q.myAnswer).includes(letter) && !q.correct

            let bg = 'bg-gray-50'
            let textCls = 'text-gray-600'
            let border = 'border-transparent'
            if (isCorrect) { bg = 'bg-green-50'; textCls = 'text-green-800'; border = 'border-green-300' }
            if (isMyWrong) { bg = 'bg-red-50';   textCls = 'text-red-700';   border = 'border-red-300'   }

            return (
              <div key={letter}
                   className={`flex items-start gap-2.5 px-3 py-2.5 rounded-xl text-sm border ${bg} ${textCls} ${border}`}>
                <span className="font-bold shrink-0 w-4">{letter}</span>
                <span className="leading-snug flex-1">
                  <OptionContent text={text} imageUrl={q.option_images?.[letter]} letter={letter} />
                </span>
                {isCorrect && <span className="ml-auto text-green-600 shrink-0">✓</span>}
                {isMyWrong && <span className="ml-auto text-red-500 shrink-0">✗</span>}
              </div>
            )
          })}

          {/* My answer summary */}
          {!q.correct && q.myAnswer && (
            <p className="text-xs text-gray-400 mt-1 px-1">
              你選了 <span className="font-semibold text-red-500">{q.myAnswer}</span>，
              正確答案是 <span className="font-semibold text-green-600">{q.answer === '送分' ? '一律給分'
                : isMultiSelect(q) ? answerLetters(q.answer).join('、') + '（複選，全對才算對）'
                : answerLetters(q.answer).join(' 或 ')}</span>
            </p>
          )}
          {!q.myAnswer && (
            <p className="text-xs text-gray-400 mt-1 px-1">未作答（時間到）</p>
          )}

          {/* AI Explain */}
          <div className="mt-2">
            <ExplainPanel
              text={explainText}
              loading={explainLoading}
              limitHit={limitHit}
              notEnoughCoins={notEnoughCoins}
              error={explainError}
              remaining={remaining}
              cost={explainCost}
              requested={explainReq}
              onRequest={() => { setExplainReq(true); explain({ question: q.question, options: q.options, answer: q.answer }) }}
              answer={q.answer}
              options={q.options}
              explanation={q.explanation}
              questionId={q.id}
              examId={q.examId || usePlayerStore.getState().exam}
              questionText={q.question}
              rocYear={q.roc_year}
              session={q.session}
              number={q.number}
              disputed={q.disputed_note || q.disputed}
              visionUncertain={q.vision_uncertain}
              subjectTags={q.subject_tags}
              meta={explainMeta}
              onVote={explainVote}
            />
            {q.id && <CommentSection targetId={questionCommentTarget(q.examId || usePlayerStore.getState().exam, q.id)} />}
          </div>
        </div>
      )}
    </div>
  )
}

/* ── Review page ─────────────────────────────────────────────── */
export default function Review() {
  const navigate = useNavigate()
  const { state } = useLocation()
  const [filter, setFilter] = useState('wrong')   // 'wrong' | 'all' | 'flagged'
  const [sortBySubject, setSortBySubject] = useState(false)   // 依弱科排序（回饋）
  const [groupBySubj, setGroupBySubj] = useState(false)   // 依科目分組（回饋 CZY）
  if (!state?.questions) {
    navigate('/')
    return null
  }

  const questions = state?.questions || []
  const stage = state?.stage || '收藏題目'
  const wrong = questions.filter(q => !q.correct)
  const flaggedCount = questions.filter(q => q.flagged).length
  let displayed = filter === 'all' ? questions
    : filter === 'flagged' ? questions.filter(q => q.flagged)
    : wrong
  // 依弱科排序：用各科正確率（弱→強）排，同科內依科目名分群
  if (sortBySubject) {
    const exam = usePlayerStore.getState().exam || 'doctor1'
    const ranked = useAccuracyStore.getState().getAllSubjects?.(exam) || []
    const rank = {}; ranked.forEach((s, i) => { rank[s.tag] = i })
    displayed = [...displayed].sort((a, b) => {
      const ra = rank[a.subject_tag] ?? 999, rb = rank[b.subject_tag] ?? 999
      if (ra !== rb) return ra - rb
      return String(a.subject_name || a.subject_tag || '').localeCompare(String(b.subject_name || b.subject_tag || ''))
    })
  }

  return (
    <div className="flex flex-col min-h-dvh no-select bg-medical-ice">
      {/* Header */}
      <div className="sticky top-0 z-10 px-4 pt-12 pb-4 grad-header">
        <div className="flex items-center gap-3 mb-1">
          <button onClick={() => navigate(-1)} className="text-white/60 text-2xl leading-none">‹</button>
          <h1 className="text-white font-bold text-xl flex-1">錯題檢討</h1>
          <span className="text-white/50 text-sm">{stage}</span>
        </div>
        <div className="flex gap-2 mt-2">
          <div className="bg-white/10 rounded-xl px-3 py-1.5 text-center">
            <p className="text-white font-bold text-lg leading-none">{questions.filter(q => q.correct).length}</p>
            <p className="text-white/50 text-xs">答對</p>
          </div>
          <div className="bg-white/10 rounded-xl px-3 py-1.5 text-center">
            <p className="text-white font-bold text-lg leading-none">{wrong.length}</p>
            <p className="text-white/50 text-xs">答錯</p>
          </div>
          <div className="bg-white/10 rounded-xl px-3 py-1.5 text-center">
            <p className="text-white font-bold text-lg leading-none">{questions.length}</p>
            <p className="text-white/50 text-xs">總題</p>
          </div>
          {flaggedCount > 0 && (
            <div className="bg-amber-400/25 rounded-xl px-3 py-1.5 text-center">
              <p className="text-amber-100 font-bold text-lg leading-none">{flaggedCount}</p>
              <p className="text-amber-100/70 text-xs">🚩 標記</p>
            </div>
          )}
          {questions.length > 0 && (
            <div className="ml-auto flex gap-1.5">
              {flaggedCount > 0 && (
                <button
                  onClick={() => setFilter(f => f === 'flagged' ? 'wrong' : 'flagged')}
                  className={`text-xs font-bold px-3 py-1.5 rounded-xl shadow active:scale-95 ${filter === 'flagged' ? 'bg-amber-400 text-white' : 'bg-white text-amber-600'}`}>
                  🚩 標記
                </button>
              )}
              <button
                onClick={() => setFilter(f => f === 'all' ? 'wrong' : 'all')}
                className={`text-xs font-bold px-3 py-1.5 rounded-xl shadow active:scale-95 ${filter === 'all' ? 'bg-medical-blue text-white' : 'bg-white text-medical-blue'}`}>
                {filter === 'all' ? '只看錯題' : '👀 全部'}
              </button>
              <button
                onClick={() => setSortBySubject(v => !v)}
                className={`text-xs font-bold px-3 py-1.5 rounded-xl shadow active:scale-95 ${sortBySubject ? 'bg-orange-500 text-white' : 'bg-white text-orange-600'}`}>
                {sortBySubject ? '✓ 依弱科' : '📚 依弱科排序'}
              </button>
              <button
                onClick={() => setGroupBySubj(v => !v)}
                className={`text-xs font-bold px-3 py-1.5 rounded-xl shadow active:scale-95 ${groupBySubj ? 'bg-teal-500 text-white' : 'bg-white text-teal-600'}`}>
                {groupBySubj ? '✓ 分科目' : '📁 分科目'}
              </button>
            </div>
          )}
        </div>
        <p className="text-white/35 text-xs mt-2">每道 AI 解說使用共用的每日配額（100次/天）{sortBySubject ? ' · 已依最弱科目優先排序' : ''}</p>
      </div>

      {/* Question list */}
      <div className="flex-1 px-4 py-4 flex flex-col gap-3">
        {displayed.length === 0 && (
          <div className="flex flex-col items-center justify-center py-20 gap-3">
            <span className="text-5xl">🎉</span>
            <p className="text-gray-400 text-sm font-medium">全部答對！太厲害了！</p>
          </div>
        )}
        {!groupBySubj && displayed.map((q, i) => (
          <ReviewCard key={q.id || i} q={q}
            index={questions.indexOf(q)} />
        ))}
        {groupBySubj && (() => {
          const groups = {}
          displayed.forEach(q => {
            const k = q.subject_name || q.subject || '未分類'
            ;(groups[k] = groups[k] || []).push(q)
          })
          const ordered = Object.entries(groups).sort((a, b) => b[1].length - a[1].length)
          return ordered.map(([name, qs]) => (
            <div key={name} className="flex flex-col gap-3">
              <div className="flex items-center gap-2 mt-1 px-1">
                <span className="w-2.5 h-2.5 rounded-full" style={{ background: getSubjectColor(name) }} />
                <span className="font-bold text-gray-700 text-sm">{name}</span>
                <span className="text-gray-400 text-xs">{qs.length} 題</span>
              </div>
              {qs.map((q, i) => (
                <ReviewCard key={q.id || i} q={q} index={questions.indexOf(q)} />
              ))}
            </div>
          ))
        })()}

        {/* 回饋（胖呆）：只練本回錯題 — 不必重做整卷或切到錯題區 */}
        {wrong.length > 0 && (
          <button
            onClick={() => {
              const n = wrong.length
              const cost = n * 2
              const { spendCoins, coins } = usePlayerStore.getState()
              if (!spendCoins(cost)) {
                if (confirm(`金幣不足！練習這 ${n} 題錯題需要 ${cost} 金幣（${n} × 2 🪙），目前只有 ${coins} 金幣\n\n要去賺金幣嗎？`)) navigate('/?reward=1')
                return
              }
              navigate('/practice', { state: { wrongPractice: wrong, keepOnCorrect: true } })
            }}
            className="w-full py-3.5 rounded-2xl font-bold text-white text-sm shadow active:scale-95 transition-transform"
            style={{ background: 'linear-gradient(135deg,#f97316,#ef4444)' }}>
            ✍️ 只練本回錯題（{wrong.length} 題 · 扣 {wrong.length * 2} 🪙）
          </button>
        )}

        {/* 底部廣告 / 贊助橫幅 */}
        <SmartBanner />

        {/* 回饋：檢討完滑到最底，提供快速回主頁入口 */}
        <button onClick={() => navigate('/')}
          className="w-full py-4 rounded-2xl font-bold text-medical-blue bg-white border-2 border-medical-blue active:scale-95 transition-transform mt-1">
          🏠 回到主頁
        </button>
      </div>
    </div>
  )
}
