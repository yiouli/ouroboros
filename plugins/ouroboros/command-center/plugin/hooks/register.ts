import type { Register } from 'claude-code'

// The command center plugin (design §13.3). It imports nothing from the service: its only
// contract is the local session API at CC_API_URL, reached with this process's own token.

/** $.http.fetch aborts any request with no complete answer within 30 s; the service answers each poll in 25 s. */
type Answer = { allow: boolean } | { answers: Record<string, string> } | { clarify: true }
/** The service's answer that the process's permission mode settles the ask, not a person. */
type ModeDecides = { mode: true }

async function api($: any, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const url = await $.env.get('CC_API_URL')
  const token = await $.env.get('CC_SESSION_TOKEN')
  if (!url || !token) throw new Error('CC_API_URL and CC_SESSION_TOKEN are not set: the command center did not start this session')
  const res = await $.http.fetch(`${url}/api/runner${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  let data: any = {}
  try {
    data = res.text ? JSON.parse(res.text) : {}
  } catch {
    data = { error: res.text }
  }
  return { status: res.status, data }
}

/** Opens a request and polls until it is answered; null when it was cancelled or failed. */
async function ask($: any, request: unknown): Promise<{ answer: Answer } | ModeDecides | { error: string }> {
  try {
    return await askOnce($, request)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

async function askOnce($: any, request: unknown): Promise<{ answer: Answer } | ModeDecides | { error: string }> {
  const opened = await api($, 'POST', '/requests', request)
  if (opened.status !== 200) return { error: opened.data?.error ?? `the command center answered ${opened.status}` }
  if (opened.data?.decides === 'mode') return { mode: true }
  const id = encodeURIComponent(String(opened.data.id))
  for (;;) {
    const r = await api($, 'GET', `/requests/${id}`)
    if (r.status === 410) return { error: 'the request was cancelled' }
    if (r.status !== 200) return { error: r.data?.error ?? `the command center answered ${r.status}` }
    if (r.data.status === 'answered') return { answer: r.data.answer as Answer }
  }
}

/**
 * Modes that settle an ask without a person: auto mode's classifier, dontAsk's refusal. The hook
 * runs before the mode settles an ask, and answering one would take it from the mode.
 */
const MODES_THAT_DECIDE = new Set(['auto', 'dontAsk'])

/** What Claude Code 2.1.316 sends back when the owner picks its own Chat about this. */
const clarify = (questions: { question: string }[]): string =>
  'The user wants to clarify these questions.\n' +
  '    This means they may have additional information, context or questions for you.\n' +
  '    Take their response into account and then reformulate the questions if appropriate.\n' +
  '    Start by asking them what they would like to clarify.\n\n' +
  '    Questions asked:\n' +
  questions.map(q => `- "${q.question}"\n  Answer: (No answer provided)`).join('\n')

export const register: Register = on => {
  // Claude Code decides first; only its "ask" verdicts go to the web app and the chat threads.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision !== 'ask') return verdict
    // A service that sets CC_MODE_ANSWERS follows mode changes and says when the mode decides; an
    // older one doesn't, and the mode the process started in is all there is to go on.
    const serviceDecides = (await $.env.get('CC_MODE_ANSWERS')) === '1'
    if (!serviceDecides && MODES_THAT_DECIDE.has((await $.env.get('CC_PERMISSION_MODE')) ?? '')) return verdict
    const r = await ask($, { kind: 'permission', tool: e.tool, input: e.input })
    if ('mode' in r) return verdict
    if ('error' in r) return { decision: 'deny', reason: `command center: ${r.error}` }
    return 'allow' in r.answer && r.answer.allow
      ? { decision: 'allow', reason: 'Allowed in the command center' }
      : { decision: 'deny', reason: 'Denied in the command center' }
  }).catch(() => ({ decision: 'deny', reason: 'command center: the permission request failed' }))

  // A session without a terminal has nobody to answer AskUserQuestion; the command center does.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e: any) => {
    const r = await ask($, { kind: 'question', questions: e.questions })
    if ('error' in r) return { deny: `No answer: ${r.error}` }
    if ('mode' in r) return { deny: 'No answer: the command center left a question to the mode' }
    if ('clarify' in r.answer) return { deny: clarify(e.questions) }
    const answers = 'answers' in r.answer ? r.answer.answers : {}
    return { result: { questions: e.questions, answers } as any }
  }).catch(() => ({ deny: 'No answer: the command center could not be reached' }))
}
