import { expect, mock, test } from 'claude-code/testing'

// The plugin's contract with the command center's local session API (design §13.3).

const ENV = { CC_API_URL: 'http://127.0.0.1:3400', CC_SESSION_TOKEN: 'tok' }

type Call = { url: string; method: string; auth: string; body: unknown }

/** Answers the plugin's fetches from a list of [status, body] in order, recording each request. */
function serviceApi(on: any, answers: [number, unknown][]): Call[] {
  const calls: Call[] = []
  on('http.fetch', ($: any, e: any) => {
    calls.push({ url: e.url, method: e.init?.method ?? 'GET', auth: e.init?.headers?.authorization, body: e.init?.body ? JSON.parse(e.init.body) : undefined })
    const [status, body] = answers.shift() ?? [500, { error: 'no answer scripted' }]
    return { value: { status, ok: status >= 200 && status < 300, headers: {}, text: JSON.stringify(body) } }
  })
  return calls
}

test('an ask waits across polls and returns the answer', async ($, on) => {
  mock.env(on, ENV)
  on('tool.check', () => ({ decision: 'ask', reason: 'Bash(pnpm deploy) needs approval' }))
  const calls = serviceApi(on, [
    [200, { id: 'R1' }],
    [200, { status: 'pending' }],
    [200, { status: 'answered', answer: { allow: true } }],
  ])
  const v = await $.tool.check({ tool: 'Bash', input: { command: 'pnpm deploy' } })
  expect(v.decision).toBe('allow')
  expect(calls.map(c => `${c.method} ${c.url.replace(ENV.CC_API_URL, '')} ${c.auth}`)).toEqual([
    'POST /api/runner/requests Bearer tok',
    'GET /api/runner/requests/R1 Bearer tok',
    'GET /api/runner/requests/R1 Bearer tok',
  ])
  expect(calls[0]!.body).toEqual({ kind: 'permission', tool: 'Bash', input: { command: 'pnpm deploy' } })
})

test('Claude Code’s own allow passes without a request', async ($, on) => {
  mock.env(on, ENV)
  on('tool.check', () => ({ decision: 'allow' }))
  const calls = serviceApi(on, [])
  expect((await $.tool.check({ tool: 'Read', input: { file_path: '/x' } })).decision).toBe('allow')
  expect(calls).toEqual([])
})

for (const mode of ['auto', 'dontAsk']) {
  test(`in ${mode} mode an ask is left to the mode, with no request`, async ($, on) => {
    mock.env(on, { ...ENV, CC_PERMISSION_MODE: mode })
    on('tool.check', () => ({ decision: 'ask', reason: 'outside the working directories' }))
    const calls = serviceApi(on, [])
    const v = await $.tool.check({ tool: 'Read', input: { file_path: '/elsewhere/README.md' } })
    expect(v).toEqual({ decision: 'ask', reason: 'outside the working directories' })
    expect(calls).toEqual([])
  })
}

test('in default mode an ask still goes to the command center', async ($, on) => {
  mock.env(on, { ...ENV, CC_PERMISSION_MODE: 'default' })
  on('tool.check', () => ({ decision: 'ask' }))
  const calls = serviceApi(on, [[200, { id: 'R1' }], [200, { status: 'answered', answer: { allow: true } }]])
  expect((await $.tool.check({ tool: 'Read', input: { file_path: '/elsewhere/README.md' } })).decision).toBe('allow')
  expect(calls).toHaveLength(2)
})

test('a cancelled request denies', async ($, on) => {
  mock.env(on, ENV)
  on('tool.check', () => ({ decision: 'ask' }))
  serviceApi(on, [[200, { id: 'R1' }], [410, { error: 'the request was cancelled' }]])
  const v = await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf build' } })
  expect(v.decision).toBe('deny')
})

test('AskUserQuestion is answered from the command center', async ($, on) => {
  mock.env(on, ENV)
  const questions = [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres', description: '' }, { label: 'SQLite', description: '' }], multiSelect: false }]
  const calls = serviceApi(on, [[200, { id: 'Q1' }], [200, { status: 'answered', answer: { answers: { 'Which database?': 'SQLite' } } }]])
  const r: any = await $.tool.call({ tool: 'AskUserQuestion', questions } as any)
  expect(r.result.answers).toEqual({ 'Which database?': 'SQLite' })
  expect(calls[0]!.body).toEqual({ kind: 'question', questions })
})

test('Chat about this in the command center refuses AskUserQuestion as Claude Code does (GH-415)', async ($, on) => {
  mock.env(on, ENV)
  const questions = [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres', description: '' }, { label: 'SQLite', description: '' }], multiSelect: false }]
  serviceApi(on, [[200, { id: 'Q1' }], [200, { status: 'answered', answer: { clarify: true } }]])
  const r: any = await $.tool.call({ tool: 'AskUserQuestion', questions } as any)
  expect(r.result).toBeUndefined()
  expect(r.deny).toMatch(/^The user wants to clarify these questions\./)
  expect(r.deny).toContain('Start by asking them what they would like to clarify.')
  expect(r.deny).toContain('- "Which database?"\n  Answer: (No answer provided)')
})

test('with the service deciding modes, an ask it leaves to the mode returns Claude Code’s verdict, with no poll', async ($, on) => {
  mock.env(on, { ...ENV, CC_MODE_ANSWERS: '1', CC_PERMISSION_MODE: 'default' })
  on('tool.check', () => ({ decision: 'ask', reason: 'outside the working directories' }))
  const calls = serviceApi(on, [[200, { decides: 'mode' }]])
  const v = await $.tool.check({ tool: 'Read', input: { file_path: '/elsewhere/README.md' } })
  expect(v).toEqual({ decision: 'ask', reason: 'outside the working directories' })
  expect(calls.map(c => c.method)).toEqual(['POST'])
})

test('with the service deciding modes, the mode the process started in no longer skips the service', async ($, on) => {
  // The process started in auto mode, but an owner switched it to default since.
  mock.env(on, { ...ENV, CC_MODE_ANSWERS: '1', CC_PERMISSION_MODE: 'auto' })
  on('tool.check', () => ({ decision: 'ask' }))
  const calls = serviceApi(on, [[200, { id: 'R1' }], [200, { status: 'answered', answer: { allow: true } }]])
  expect((await $.tool.check({ tool: 'Bash', input: { command: 'pnpm deploy' } })).decision).toBe('allow')
  expect(calls).toHaveLength(2)
})

