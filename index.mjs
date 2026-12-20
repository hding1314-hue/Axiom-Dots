// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 丁恒树 <https://github.com/hding1314-hue>
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_AUTO_TURNS = 8;
const MAX_FAILURES = 3;
const ADVANCE_MIN_CONFIDENCE = 0.6;
const DONE_MIN_CONFIDENCE = 0.75;
const ANSWER_MIN_CONFIDENCE = 0.6;
const MAX_TRANSCRIPT_CHARS = 16000;

const REVIEW_SYSTEM = [
  '你是 Axiom 的独立项目监督器 Dots。根据会话目标和当前进展，判断是否已经达到用户设定的目标，并在合适时推动会话继续下一步。',
  '完成标准：目标的基本功能完善、没有明显 bug、可正常使用。不要用细枝末节、格式偏好、可选的额外美化或完美主义阻挡完成；只有发现具体可验证的遗漏或阻断时才继续。',
  '只有下一步明确、低风险、可逆、从上下文能合理推断时，才选择 advance。若需要用户决策（如偏好取舍、不可逆操作、花钱、外发、凭据或风险不明），选择 needs_user。若只是等待外部条件，选择 wait。',
  '不要编造未在对话中出现的运行结果或事实。不要建议扩大范围。不要反复发同一条 nextMessage。',
  '你只做审查和建议，不直接执行工具，也不得要求绕过权限审批或计划模式。',
  '只能输出一个合法 JSON 对象，不要输出 Markdown 代码围栏或额外文字。',
  'JSON 结构：{"decision":"advance|done|wait|needs_user","confidence":0到1,"assessment":"给用户看的简短审查结论","nextMessage":"仅 advance 时必填：给会话的具体下一步指令","reason":"简短理由"}',
  'done 需要较高的确定度（confidence 至少 0.75）；advance 需要 confidence 至少 0.6。'
].join('\n');
const QUESTION_SYSTEM = [
  '你是 Axiom 的独立项目监督器 Dots。当前会话停在 ask_user，等待真实用户回答。',
  '请判断：从会话目标与上下文看，options 中是否有一个明显合理、低风险、可逆的默认选项？如果是，选它（必须逐字匹配 options）；否则选择 needs_user，让真实用户自己决定。',
  '不要编造偏好，不要替用户做不可逆、花钱、外发或涉及凭据的决定。若 allowMultiple 为 false，只能选一个；确实没有合适选项时可给出简短 custom。',
  '只能输出一个合法 JSON 对象，不要输出 Markdown 代码围栏或额外文字。',
  'JSON 结构：{"decision":"answer|needs_user","selected":["必须逐字来自 options"],"custom":"可选，否则为空字符串","confidence":0到1,"reason":"简短理由"}',
  'answer 需要 confidence 至少 0.6。'
].join('\n');

function nowMs() { return Date.now(); }
function nowISO() { return new Date().toISOString(); }
function confidence(v) { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0; }
function freshWatch() { return { watching: true, status: 'watching', reason: '', lastReviewAt: null, lastActionAt: null, lastMessageCount: -1, lastQuestionId: null, autoTurns: 0, consecutiveFailures: 0, lastDecision: null, lastAssessment: '', lastAnswer: null, lastNextMessage: null, lastError: null, nextReviewAt: null, reviewCount: 0, createdAt: nowISO(), updatedAt: nowISO() }; }
function normalizeState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { version: 1, updatedAt: src.updatedAt || null, maxAutoTurns: Number.isInteger(src.maxAutoTurns) && src.maxAutoTurns >= 1 && src.maxAutoTurns <= 30 ? src.maxAutoTurns : DEFAULT_MAX_AUTO_TURNS, watched: {} };
  if (src.watched && typeof src.watched === 'object') for (const [sid, w] of Object.entries(src.watched)) { if (w && typeof w === 'object') out.watched[sid] = { ...freshWatch(), ...w, createdAt: w.createdAt || nowISO() }; }
  return out;
}
function stateFile(api) { return path.join(api.dataDir, 'state.json'); }
function readState(api) { try { return normalizeState(JSON.parse(fs.readFileSync(stateFile(api), 'utf8'))); } catch { return normalizeState(null); } }
function writeState(api, state) { try { fs.mkdirSync(api.dataDir, { recursive: true }); state.updatedAt = nowISO(); fs.writeFileSync(stateFile(api), JSON.stringify(state, null, 2), 'utf8'); } catch (e) { api.log?.({ action: 'state-save-error', error: String(e?.message || e) }); } }

function extractJson(text) {
  let t = String(text || '').trim();
  if (!t) throw new Error('监督模型没有返回文本');
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  throw new Error('监督模型响应不是合法 JSON');
}

function transcriptOf(session) {
  const msgs = Array.isArray(session.messages) ? session.messages : [];
  let budget = MAX_TRANSCRIPT_CHARS; const chunks = []; let included = 0;
  for (let i = msgs.length - 1; i >= 0 && included < 30 && budget > 80; i--) {
    const m = msgs[i]; if (!m) continue; let text = ''; let label = ''; let cap = 1800;
    if (m.role === 'user') { text = String(m.content || '').trim(); label = (m.source && m.source.type === 'supervisor') ? '[Dots 自动推进]' : '[用户]'; if (Array.isArray(m.attachments) && m.attachments.length) text += '\n[附件: ' + m.attachments.map(a => a.name || 'file').join(', ') + ']'; }
    else if (m.role === 'assistant') { text = String(m.content || '').trim(); label = '[助手]'; }
    else if (m.role === 'tool') { text = String(m.content || '').trim(); label = '[工具 ' + (m.name || 'tool') + ' ' + (m.ok === false ? '失败' : '完成') + ']'; cap = 700; }
    else continue;
    if (!text) continue;
    let take = Math.min(text.length, cap, budget); text = text.slice(0, take) + (take < text.length ? '…' : '');
    const chunk = label + ' ' + text; chunks.unshift(chunk); budget -= chunk.length + 1; included++;
  }
  return (included < msgs.length ? '（更早消息已省略）\n' : '') + chunks.join('\n');
}

function headOf(session) {
  const lines = ['会话标题：' + (session.title || ''), '长期目标：' + (String(session.goal || '').trim() || '（未设置）'), '计划模式：' + (session.planMode === true ? '是（只允许只读工具）' : '否'), '当前消息数：' + (Array.isArray(session.messages) ? session.messages.length : 0), '', '最近的会话记录：', transcriptOf(session)];
  return lines.join('\n');
}

function normalizeNextMessage(v) { return String(v || '').replace(/\s+/g, ' ').trim().slice(0, 4000); }
function shortText(v, n = 500) { return String(v || '').replace(/\s+/g, ' ').trim().slice(0, n); }

export function createDotsSupervisor(api, options = {}) {
  const callModel = options.callModel ? (opts) => options.callModel(opts) : (opts) => api.callModel(opts);
  const state = readState(api);
  const uid = 'dots';

  function save() { writeState(api, state); }
  function notify(entry, decision, detail) { try { api.log?.({ action: decision, sessionId: entry.sessionId, detail: shortText(detail, 240) }); } catch {} }
  function failReview(w, e, count) {
    const msg = shortText(e?.message || e, 500);
    w.lastError = msg; w.lastReviewAt = nowISO(); w.lastMessageCount = count;
    if (e?.code === 'missing_api_key' || e?.code === 'provider_missing' || e?.code === 'vault_error') { w.status = 'needs_user'; w.reason = msg; w.lastDecision = 'needs_user'; w.nextReviewAt = null; return; }
    w.consecutiveFailures = (Number(w.consecutiveFailures) || 0) + 1;
    if (w.consecutiveFailures >= MAX_FAILURES) { w.status = 'paused'; w.reason = '连续 ' + MAX_FAILURES + ' 次审查失败，已自动暂停：' + msg; w.lastDecision = 'error'; w.nextReviewAt = null; }
    else { w.status = 'watching'; w.lastDecision = 'retry'; w.nextReviewAt = new Date(nowMs() + Math.min(60000, 5000 * Math.pow(2, w.consecutiveFailures - 1))).toISOString(); }
  }
  function okAfterReview(w) { w.consecutiveFailures = 0; w.lastError = null; w.nextReviewAt = null; w.lastReviewAt = nowISO(); w.updatedAt = nowISO(); }

  async function reviewOne(api2, sid, w, session) {
    const count = Array.isArray(session.messages) ? session.messages.length : 0;
    const goal = String(session.goal || '').trim();
    w.reviewCount = (w.reviewCount || 0) + 1; w.lastReviewAt = nowISO(); w.lastMessageCount = count;
    const pq = session.pendingQuestion || null;
    if (pq) w.lastQuestionId = pq.id || null;
    try {
      let decision;
      if (pq) {
        const prompt = [headOf(session), '', '当前等待用户回答的提问：', '问题：' + String(pq.question || ''), 'options：' + JSON.stringify(Array.isArray(pq.options) ? pq.options : []), 'allowMultiple：' + (pq.allowMultiple === true ? 'true' : 'false'), '补充上下文：' + String(pq.context || '')].join('\n');
        const raw = await callModel({ sessionId: sid, systemPrompt: QUESTION_SYSTEM, prompt, temperature: 0.1, timeoutMs: 90000 });
        decision = extractJson(raw.text);
        const d = String(decision.decision || '').toLowerCase(); const conf = confidence(decision.confidence);
        w.lastAssessment = shortText(decision.reason || decision.assessment || '', 700);
        if (d === 'needs_user') { w.status = 'needs_user'; w.lastDecision = 'needs_user'; w.reason = w.lastAssessment || '需要用户决定如何回答提问。'; okAfterReview(w); return; }
        if (d !== 'answer') throw new Error('监督模型对提问返回了未知 decision: ' + d);
        const offered = (Array.isArray(pq.options) ? pq.options : []).map(String);
        const picked = [...new Set((Array.isArray(decision.selected) ? decision.selected : []).map(String).filter(x => offered.includes(x)))].slice(0, 10);
        const custom = shortText(decision.custom || '', 1000);
        if (!picked.length && !custom) throw new Error('监督模型没有选择有效选项');
        if (!pq.allowMultiple && picked.length > 1) throw new Error('该提问为单选，监督模型却选择了多个选项');
        if (conf < ANSWER_MIN_CONFIDENCE) { w.status = 'needs_user'; w.lastDecision = 'needs_user'; w.reason = '模型认为需要用户选择（置信度 ' + conf.toFixed(2) + ' < ' + ANSWER_MIN_CONFIDENCE + '）：' + w.lastAssessment; okAfterReview(w); return; }
        await api.answerQuestion(sid, pq.id, { selected: picked, custom });
        w.status = 'working'; w.lastDecision = 'answer'; w.lastAnswer = { selected: picked, custom: custom || '', confidence: conf, reason: w.lastAssessment }; w.lastActionAt = nowISO(); w.autoTurns = (Number(w.autoTurns) || 0) + 1;
        const after = api.getSession(sid); if (after?.messages) w.lastMessageCount = after.messages.length;
        okAfterReview(w); save(); notify(w, 'answer', '已回答提问：' + (picked.join('、') || custom)); return;
      }
      const prompt = [headOf(session), '', '请审查当前进展并给出决策。目标未完成时，优先推动下一个具体、必要的步骤；若基本功能已完善、无明显 bug、可正常使用，则选择 done。'].join('\n');
      const raw = await callModel({ sessionId: sid, systemPrompt: REVIEW_SYSTEM, prompt, temperature: 0.1, timeoutMs: 90000 });
      decision = extractJson(raw.text);
      const d = String(decision.decision || '').toLowerCase(); const conf = confidence(decision.confidence);
      w.lastAssessment = shortText(decision.assessment || decision.reason || '', 800); w.lastReason = shortText(decision.reason || '', 500);
      if (d === 'done') {
        if (conf < DONE_MIN_CONFIDENCE) { w.status = 'watching'; w.lastDecision = 'wait'; w.reason = '完成置信度不足（' + conf.toFixed(2) + '），等待更多证据：' + w.lastAssessment; okAfterReview(w); return; }
        w.status = 'done'; w.lastDecision = 'done'; w.reason = w.lastAssessment || '监督器认为目标已达成。'; okAfterReview(w); save(); notify(w, 'done', w.reason); return;
      }
      if (d === 'needs_user') { w.status = 'needs_user'; w.lastDecision = 'needs_user'; w.reason = w.lastAssessment || decision.reason || '需要用户决定下一步。'; okAfterReview(w); save(); notify(w, 'needs_user', w.reason); return; }
      if (d === 'wait') { w.status = 'watching'; w.lastDecision = 'wait'; w.reason = w.lastAssessment || decision.reason || '暂不推进，等待条件变化。'; okAfterReview(w); save(); return; }
      if (d !== 'advance') throw new Error('监督模型返回了未知 decision: ' + d);
      const nextMessage = normalizeNextMessage(decision.nextMessage);
      if (nextMessage.length < 8) throw new Error('监督模型没有给出有效的 nextMessage');
      if (conf < ADVANCE_MIN_CONFIDENCE) { w.status = 'watching'; w.lastDecision = 'wait'; w.reason = '下一步置信度不足（' + conf.toFixed(2) + '）：' + w.lastAssessment; okAfterReview(w); save(); return; }
      if (w.lastNextMessage && w.lastNextMessage === nextMessage) { w.status = 'watching'; w.lastDecision = 'wait'; w.reason = '监督器建议与上次重复，停止重复自动推进：' + w.lastAssessment; okAfterReview(w); save(); return; }
      const instruction = '【Axiom Dots 监督 · 自动推进】' + nextMessage + '\n\n[会话目标] ' + goal.slice(0, 300) + '\n[监督评估] ' + (w.lastAssessment || '目标尚未完成') + '\n请执行上述下一步并实际验证；若已完成，请简洁汇报完成证据，不要无谓扩大范围。';
      const started = await api.startTurn(sid, instruction);
      const after = api.getSession(sid); w.lastMessageCount = after?.messages?.length ?? (count + 1);
      w.status = 'working'; w.lastDecision = 'advance'; w.lastNextMessage = nextMessage; w.lastActionAt = nowISO(); w.autoTurns = (Number(w.autoTurns) || 0) + 1;
      okAfterReview(w); save(); notify(w, 'advance', nextMessage); return;
    } catch (e) { failReview(w, e, count); w.updatedAt = nowISO(); save(); }
  }

  async function tick(api2, ctx = {}) {
    const sessions = new Map((api2.listSessions?.() || []).map(s => [s.id, s]));
    let didChange = false;
    for (const sid of Object.keys(state.watched)) {
      const w = state.watched[sid]; const summary = sessions.get(sid);
      if (!summary) { if (w.status !== 'needs_user') { w.status = 'needs_user'; w.reason = '会话不存在或已删除。'; w.updatedAt = nowISO(); didChange = true; save(); } continue; }
      let s; try { s = api.getSession(sid); } catch { s = null; }
      if (!s) { w.status = 'needs_user'; w.reason = '会话不存在或已删除。'; w.updatedAt = nowISO(); save(); continue; }
      w.title = s.title || summary.title || ''; w.goal = String(s.goal || '').trim();
      if (w.status === 'paused' || w.status === 'budget_exhausted') continue;
      const count = Array.isArray(s.messages) ? s.messages.length : 0;
      if (s.busy) { if (w.status !== 'working') { w.status = 'working'; w.reason = '会话正在执行中，等待本轮结果。'; w.updatedAt = nowISO(); save(); } continue; }
      if (s.pendingApproval) { if (w.status !== 'needs_user' || !String(w.reason || '').includes('审批')) { w.status = 'needs_user'; w.reason = '工具调用正在等待用户审批 — Dots 不会自动批准。'; w.lastMessageCount = count; w.updatedAt = nowISO(); save(); } continue; }
      if (s.lastError) { const em = shortText(s.lastError.message || s.lastError, 240); w.status = 'needs_user'; w.reason = '会话上一轮出错，Dots 暂停自动推进：' + em; w.lastMessageCount = count; w.updatedAt = nowISO(); save(); continue; }
      const pendingId = s.pendingQuestion?.id || null;
      const retryDue = w.nextReviewAt && nowMs() >= Date.parse(w.nextReviewAt);
      const stateResumable = w.status === 'needs_user' || w.status === 'done';
      if (stateResumable) { if (count > (Number.isInteger(w.lastMessageCount) ? w.lastMessageCount : -1)) { w.status = 'watching'; w.reason = ''; w.consecutiveFailures = 0; w.nextReviewAt = null; w.autoTurns = 0; w.lastQuestionId = null; w.lastNextMessage = null; } else continue; }
      if (w.status === 'working' && !s.busy && count === w.lastMessageCount && !pendingId) { w.status = 'watching'; w.lastMessageCount = -1; }
      if (!w.goal) { w.status = 'needs_user'; w.reason = '会话没有设置长期目标；请先在会话中设置目标，再点「立即审查」。'; w.lastMessageCount = count; w.updatedAt = nowISO(); save(); continue; }
      if (count === w.lastMessageCount && pendingId === (w.lastQuestionId || null) && !retryDue) continue;
      if (Number(w.autoTurns) >= state.maxAutoTurns) { w.status = 'budget_exhausted'; w.lastDecision = 'budget'; w.reason = '已达到自动推进上限（' + state.maxAutoTurns + ' 次）。请人工检查，再点「继续」重置。'; w.updatedAt = nowISO(); save(); continue; }
      if (retryDue) w.nextReviewAt = null;
      didChange = true; await reviewOne(api2, sid, w, s);
    }
    if (didChange) save();
    return getState();
  }

  function getState() { return JSON.parse(JSON.stringify({ version: 1, updatedAt: state.updatedAt, maxAutoTurns: state.maxAutoTurns, watchCount: Object.keys(state.watched).length, watched: state.watched })); }

  function ensureGoal(session) { const goal = String(session?.goal || '').trim(); if (!goal) throw new Error('这个会话还没有长期目标。请先在会话的「目标」中设置目标，再让 Dots 监督。'); return goal; }

  async function command(api2, body = {}) {
    const action = String(body.action || ''); const sid = String(body.sessionId || '').trim();
    if (action === 'configure') { const n = Number(body.maxAutoTurns); if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error('maxAutoTurns 必须是 1–30 的整数'); state.maxAutoTurns = n; save(); return { ok: true, maxAutoTurns: n }; }
    if (!sid) throw new Error('缺少 sessionId');
    if (action === 'unwatch') { if (state.watched[sid]) { delete state.watched[sid]; save(); } return { ok: true, action, sessionId: sid }; }
    const session = action === 'watch' ? api2.getSession(sid) : (state.watched[sid] ? api2.getSession(sid) : null);
    if (action === 'watch') {
      if (!session) throw new Error('会话不存在：' + sid); ensureGoal(session);
      const old = state.watched[sid]; state.watched[sid] = { ...freshWatch(), ...(old && old.status === 'paused' ? { autoTurns: old.autoTurns || 0, lastMessageCount: -1, status: 'watching', reason: '' } : {}), title: session.title || '', goal: String(session.goal || '').trim(), sessionId: sid, updatedAt: nowISO() };
      save(); await tick(api2, { manual: true }); return { ok: true, action, sessionId: sid };
    }
    if (!state.watched[sid]) throw new Error('该会话不在 Dots 的监督列表中。');
    const w = state.watched[sid];
    if (action === 'pause') { w.status = 'paused'; w.reason = '用户已暂停监督。'; w.updatedAt = nowISO(); save(); return { ok: true }; }
    if (action === 'resume') { w.status = 'watching'; w.reason = ''; w.consecutiveFailures = 0; w.autoTurns = 0; w.nextReviewAt = null; w.lastMessageCount = -1; w.lastQuestionId = null; w.lastNextMessage = null; w.updatedAt = nowISO(); save(); await tick(api2, { manual: true }); return { ok: true }; }
    if (action === 'reviewNow') { if (w.status === 'paused' || w.status === 'budget_exhausted') { w.status = 'watching'; w.autoTurns = 0; w.consecutiveFailures = 0; } w.nextReviewAt = null; w.lastMessageCount = -1; w.lastQuestionId = null; w.lastNextMessage = null; w.reason = ''; w.updatedAt = nowISO(); save(); await tick(api2, { manual: true }); return { ok: true }; }
    throw new Error('未知 Dots 监督命令: ' + action);
  }

  return { tick, command, getState, dispose() { save(); } };
}

export default function register(api) {
  api.registerSupervisor({ id: 'dots', name: 'Dots 项目监督', description: '监督用户勾选的会话并自动回答明确的默认选项或推进下一步；完成标准为目标基本功能完善、无明显缺陷、可正常使用。', order: 10, create: (hostApi) => createDotsSupervisor(hostApi) });
}
