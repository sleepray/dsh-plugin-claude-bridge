/**
 * Host 半冒烟测试：用假的 ctx 模拟 sessionController / agents / goals，
 * 不需要 DSH。运行：node --test test/
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, planGoal, validateTask, resolveConfig } from '../lib/index.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 等条件成立，超时报错。 */
async function waitFor(fn, timeout = 8_000) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeout) throw new Error('waitFor 超时')
    await sleep(100)
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 假宿主：记录调用，允许测试驱动目标 phase 与 Agent 状态。 */
function makeHost() {
  const listeners = new Map()
  const agents = new Map()
  const goals = new Map()
  const disposers = []
  const calls = { create: [], prompt: [], goalCreate: [], pause: [], rename: [], attach: [] }
  let seq = 0

  function emit(name, ...args) {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }

  function makeAgent(id) {
    const agent = {
      id,
      status: 'idle',
      session: { id, ownEvents: () => [] },
      cancel: () => { agent.setStatus('idle') },
      setStatus(status) {
        agent.status = status
        emit('agent/status', { agent, status })
      },
    }
    return agent
  }

  const ctx = {
    logger: { info() {}, warn() {} },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    get(name) {
      if (name === 'sessionTitle') return { rename: (session, title) => calls.rename.push([session.id, title]) }
      if (name === 'workspaceRegistry') {
        return { resolveByPath: async () => ({ attachSession: async id => calls.attach.push(id) }) }
      }
      return undefined
    },
    agents: { get: id => agents.get(id) },
    sessionController: {
      async create(request) {
        calls.create.push(request)
        const sessionId = `session-test-${String(++seq)}`
        agents.set(sessionId, makeAgent(sessionId))
        return { sessionId }
      },
      async resolveAgent(sessionId) {
        const agent = agents.get(sessionId)
        return agent === undefined ? { error: new Error('not found') } : { agent }
      },
      async prompt(request) {
        calls.prompt.push(request)
        const agent = agents.get(request.sessionId)
        setTimeout(() => agent.setStatus('running'), 20)
        return { accepted: true }
      },
      async selectModel(request) {
        return { selected: request }
      },
    },
    goals: {
      create(agent, request) {
        calls.goalCreate.push({ sessionId: agent.id, ...request })
        const view = {
          id: `goal-${agent.id}`, revision: 1, objective: request.objective, phase: 'active',
          maxGoalRounds: request.maxGoalRounds ?? 256, roundsStarted: 0, createdAt: 1, updatedAt: 1, activation: 'armed',
        }
        goals.set(agent.id, view)
        return { ...view }
      },
      get(agent) {
        const view = goals.get(agent.id)
        return view === undefined ? undefined : { ...view }
      },
      pause(agent, ref) {
        calls.pause.push(ref)
        const view = goals.get(agent.id)
        Object.assign(view, { phase: 'paused', activation: 'disarmed', revision: view.revision + 1 })
        return { ...view }
      },
      resume(agent) {
        const view = goals.get(agent.id)
        Object.assign(view, { phase: 'active', activation: 'armed', revision: view.revision + 1 })
        return { ...view }
      },
    },
  }

  /** 模拟一个目标轮：running → 助手消息 → turn/end → idle。 */
  function runRound(sessionId, text, mutate) {
    const agent = agents.get(sessionId)
    const view = goals.get(sessionId)
    agent.setStatus('running')
    if (view !== undefined) {
      view.roundsStarted += 1
      emit('goal/changed', { agent, change: { operation: 'edit' } })
    }
    emit('session/event', agent.session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text }] }, usage: { inputTokens: 100, outputTokens: 10 } },
    })
    if (mutate !== undefined) {
      mutate(view)
      emit('goal/changed', { agent, change: { operation: 'complete' } })
    }
    emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    agent.setStatus('idle')
  }

  return { ctx, calls, agents, goals, runRound, dispose: () => disposers.forEach(fn => fn()) }
}

async function makeRoot() {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'claude-bridge-test-'))
  const work = path.join(base, 'work')
  await fsp.mkdir(work, { recursive: true })
  await fsp.writeFile(path.join(work, 'p.md'), '分三轮往 g.txt 追加三行')
  return { base, work, root: path.join(base, '.claude-bridge') }
}

const CONFIG = (root, work) => ({ root, allowedRoots: [work], pollMs: 1_000, tickMs: 500 })

test('resolveConfig 默认 allowedRoots 为根目录的上级', () => {
  const cfg = resolveConfig({ root: '/a/b/.claude-bridge' })
  assert.deepEqual(cfg.allowedRoots, ['/a/b'])
  assert.equal(cfg.maxConcurrent, 1)
  assert.equal(cfg.pollMs, 10_000)
})

test('planGoal：短提示词直接当 objective，长提示词先发首条消息', () => {
  const short = planGoal({ text: 'do it', promptPath: '/x/p.md' }, 100)
  assert.deepEqual(short, { objective: 'do it', firstMessage: undefined })
  const long = planGoal({ text: 'x'.repeat(500), promptPath: '/x/p.md' }, 100)
  assert.match(long.objective, /\/x\/p\.md/)
  assert.equal(long.firstMessage.length, 500)
})

test('validateTask 拒绝 allowedRoots 外的 cwd 与逃出 cwd 的 promptFile', async () => {
  const { work, root } = await makeRoot()
  const cfg = resolveConfig(CONFIG(root, work))
  await assert.rejects(validateTask({ cwd: os.tmpdir(), prompt: 'x' }, 't1', cfg), /allowedRoots/)
  await assert.rejects(validateTask({ cwd: work, promptFile: '../../etc/hosts' }, 't1', cfg), /不存在|不在 cwd/)
  await assert.rejects(validateTask({ id: 'other', cwd: work, prompt: 'x' }, 't1', cfg), /不一致/)
  const ok = await validateTask({ cwd: work, promptFile: 'p.md', maxGoalRounds: 5 }, 't1', cfg)
  assert.equal(ok.mode, 'goal')
  assert.equal(ok.maxGoalRounds, 5)
})

test('goal 任务：建会话 → 建目标 → 多轮 → complete，写 status / result 并归档', async () => {
  const { work, root } = await makeRoot()
  const host = makeHost()
  apply(host.ctx, CONFIG(root, work))
  await fsp.mkdir(path.join(root, 'inbox'), { recursive: true })
  await fsp.writeFile(path.join(root, 'inbox', 'g1.task.json'), JSON.stringify({
    title: '三轮追加', cwd: work, promptFile: 'p.md', mode: 'goal', maxGoalRounds: 5, expectReport: 'g.txt',
  }))
  await waitFor(() => host.calls.goalCreate.length === 1)
  const sessionId = host.calls.goalCreate[0].sessionId
  assert.equal(host.calls.goalCreate[0].objective, '分三轮往 g.txt 追加三行')
  assert.equal(host.calls.goalCreate[0].maxGoalRounds, 5)
  assert.deepEqual(host.calls.rename, [[sessionId, '三轮追加']])
  assert.deepEqual(host.calls.attach, [sessionId])
  assert.equal(host.calls.prompt.length, 0, '短提示词不应额外发消息')

  host.runRound(sessionId, 'line1 done')
  host.runRound(sessionId, 'line2 done')
  const status = await waitFor(async () => {
    const value = await readJson(path.join(root, 'outbox', 'g1.status.json'))
    return value?.roundsStarted === 2 ? value : undefined
  })
  assert.equal(status.state, 'running')
  assert.equal(status.phase, 'active')
  assert.equal(status.activation, 'armed')
  assert.equal(status.sessionId, sessionId)

  await fsp.writeFile(path.join(work, 'g.txt'), 'line1\nline2\nline3\n')
  host.runRound(sessionId, '三行都写好了', (view) => { view.phase = 'complete'; view.activation = 'disarmed' })
  const result = await waitFor(() => readJson(path.join(root, 'outbox', 'g1.result.json')))
  assert.equal(result.outcome, 'complete')
  assert.equal(result.roundsStarted, 3)
  assert.equal(result.lastAssistantMessage, '三行都写好了')
  assert.deepEqual(result.tokens, { input: 300, output: 30, cacheRead: 0, cacheWrite: 0 })
  assert.equal(result.report.exists, true)
  assert.equal(result.report.updatedSinceStart, true)
  await waitFor(() => fsp.access(path.join(root, 'archive', 'g1.task.json')).then(() => true, () => false))
  const finalStatus = await readJson(path.join(root, 'outbox', 'g1.status.json'))
  assert.equal(finalStatus.state, 'finished')
  host.dispose()
})

test('prompt 任务：一轮结束即 complete；非法任务写 error；取消标记暂停目标', async () => {
  const { work, root } = await makeRoot()
  const host = makeHost()
  apply(host.ctx, { ...CONFIG(root, work), maxConcurrent: 3 })
  const inbox = path.join(root, 'inbox')
  await fsp.mkdir(inbox, { recursive: true })
  await fsp.writeFile(path.join(inbox, 'p1.task.json'), JSON.stringify({ cwd: work, prompt: '说一句话', mode: 'prompt' }))
  await fsp.writeFile(path.join(inbox, 'bad.task.json'), '{ not json')
  await fsp.writeFile(path.join(inbox, 'c1.task.json'), JSON.stringify({ cwd: work, prompt: '一直做下去', mode: 'goal' }))

  await waitFor(() => host.calls.prompt.length === 1 && host.calls.goalCreate.length === 1)
  const promptSession = host.calls.prompt[0].sessionId
  await sleep(100)
  host.runRound(promptSession, '你好')
  const p1 = await waitFor(() => readJson(path.join(root, 'outbox', 'p1.result.json')))
  assert.equal(p1.outcome, 'complete')
  assert.equal(p1.lastAssistantMessage, '你好')

  const bad = await waitFor(() => readJson(path.join(root, 'outbox', 'bad.result.json')))
  assert.equal(bad.outcome, 'error')
  assert.equal(bad.blocker.code, 'invalid-task')

  await fsp.writeFile(path.join(inbox, 'c1.cancel'), '')
  const c1 = await waitFor(() => readJson(path.join(root, 'outbox', 'c1.result.json')))
  assert.equal(c1.outcome, 'cancelled')
  assert.equal(host.calls.pause.length, 1)
  host.dispose()
})
