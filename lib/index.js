/**
 * Claude 桥接 —— Host 插件。
 *
 * Claude 往 `<root>/inbox/` 写 `<id>.task.json`，本插件在 DSH 进程里领取任务：
 * 新建会话（桌面端侧栏可见），按 `mode: goal` 建目标并交给 goal-round-driver
 * 自动多轮续跑，或按 `mode: prompt` 发一条消息等它跑完一轮。执行过程持续覆盖
 * `outbox/<id>.status.json`，结束时写一次 `outbox/<id>.result.json`，任务文件
 * 归档到 `archive/`。
 *
 * 用到的宿主接口（均已在 app.asar 的 @deepseek-ai/* 源码中核对）：
 * - `sessionController.create({ cwd, agentPreset? }) → { sessionId, agentPreset? }`
 * - `sessionController.resolveAgent(sessionId) → { agent } | { error }`
 * - `sessionController.prompt({ requestId, sessionId, mode, content }, signal)`
 * - `sessionController.selectModel({ sessionId, provider, model, reasoningEffort? })`
 * - `goals.create(agent, { objective, maxGoalRounds? }) → GoalView`（创建即 armed）
 * - `goals.get(agent) → GoalView | undefined`、`goals.pause(agent, ref)`、`goals.resume(agent, ref)`
 * - 事件 `goal/changed`、`agent/status`、`agent/created`、`session/event`
 * - 可选服务 `sessionTitle.rename(session, title)`、`workspaceRegistry.resolveByPath(cwd)`
 * - 可选服务 `agentTeams.setEnabled(rootAgent, enabled)`（「使用智能体团队」开关，只能在根会话上调用）
 *
 * 插件本身不执行 shell、不读凭据；会话的工具审批、沙箱、模型都沿用 profile 设置。
 *
 * @module dsh-plugin-claude-bridge
 */

import { mkdirSync, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'claude-bridge'

/** 建会话、解析 Agent、读写目标都离不开这三个服务。 */
export const inject = ['sessionController', 'agents', 'goals']

/** 默认根目录：默认工作区下的 `.claude-bridge/`。 */
const DEFAULT_ROOT = path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace', '.claude-bridge')

/** 合法任务 id：文件名安全，最长 120 字符。 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

/** 任务文件后缀。 */
const TASK_SUFFIX = '.task.json'

/** 取消标记后缀（内容任意，可为空）。 */
const CANCEL_SUFFIX = '.cancel'
/** 给运行中任务追加消息：`inbox/<id>.message.md`，内容原样以 queue 方式发进会话。 */
const MESSAGE_SUFFIX = '.message.md'
/** 单条追加消息的最大字符数。 */
const MESSAGE_MAX_CHARS = 20_000

/** 锁文件心跳超过这个时长就视为失效。 */
const LOCK_STALE_MS = 90_000

/**
 * 把数字配置夹到给定区间。
 * @param value - 原始配置值。
 * @param fallback - 缺省值。
 * @param min - 下限。
 * @param max - 上限。
 * @returns 合法整数。
 */
function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * 解析并补全配置。
 * @param config - profile 行里的 config。
 * @returns 补全后的配置。
 */
export function resolveConfig(config = {}) {
  const root = typeof config.root === 'string' && config.root.length > 0 ? path.resolve(config.root) : DEFAULT_ROOT
  const allowedRoots = Array.isArray(config.allowedRoots) && config.allowedRoots.length > 0
    ? config.allowedRoots.filter(item => typeof item === 'string' && item.length > 0).map(item => path.resolve(item))
    : [path.dirname(root)]
  return {
    enabled: config.enabled !== false,
    root,
    allowedRoots,
    pollMs: clampInt(config.pollMs, 10_000, 1_000, 600_000),
    tickMs: clampInt(config.tickMs, 3_000, 500, 60_000),
    maxConcurrent: clampInt(config.maxConcurrent, 2, 1, 8),
    defaultMaxGoalRounds: clampInt(config.defaultMaxGoalRounds, 256, 1, 100_000),
    objectiveMaxChars: clampInt(config.objectiveMaxChars, 4_000, 200, 200_000),
    pausedTimeoutMinutes: clampInt(config.pausedTimeoutMinutes, 120, 1, 100_000),
    stalledTimeoutMinutes: clampInt(config.stalledTimeoutMinutes, 30, 1, 100_000),
    lastMessageMaxChars: clampInt(config.lastMessageMaxChars, 20_000, 200, 1_000_000),
    resumeOnRestart: config.resumeOnRestart !== false,
  }
}

/**
 * 带本地时区偏移的 ISO 时间，方便人读。
 * @param ms - epoch 毫秒；缺省为当前时间。
 * @returns 形如 `2026-12-01T10:00:00.000+08:00`。
 */
export function localIso(ms = Date.now()) {
  const date = new Date(ms)
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * 判断 child 是否等于或位于 parent 之内（都应是绝对路径）。
 * @param parent - 父目录。
 * @param child - 待检查路径。
 * @returns 是否在内。
 */
export function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * 原子写 JSON：先写临时文件再 rename，读方不会看到半截内容。
 * @param file - 目标路径。
 * @param value - 可序列化对象。
 */
async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await fsp.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fsp.rename(tmp, file)
}

/**
 * 读 JSON，失败返回 undefined。
 * @param file - 文件路径。
 * @returns 解析结果。
 */
async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 从助手消息里拼出可读文本（只取 text 块）。
 * @param message - AssistantMessage。
 * @returns 文本，可能为空串。
 */
function assistantText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n').trim()
}

/**
 * 截断长文本。
 * @param text - 原文。
 * @param max - 最大字符数。
 * @returns 截断后的文本。
 */
function truncate(text, max) {
  if (typeof text !== 'string') return ''
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，原文 ${text.length} 字符）`
}

/**
 * 把异常转成可写进 JSON 的对象。
 * @param error - 任意异常。
 * @returns `{ code, message }`。
 */
function errorInfo(error) {
  if (error instanceof Error) {
    return { code: typeof error.code === 'string' ? error.code : 'error', message: error.message }
  }
  if (typeof error === 'object' && error !== null && typeof error.message === 'string') {
    return { code: typeof error.code === 'string' ? error.code : 'error', message: error.message }
  }
  return { code: 'error', message: String(error) }
}

/**
 * 校验任务文件内容，解析出执行所需的一切。
 * @param raw - 任务 JSON。
 * @param fileId - 文件名里的 id。
 * @param cfg - 插件配置。
 * @returns 规范化后的任务。
 * @throws 校验失败时抛出带中文说明的 Error。
 */
export async function validateTask(raw, fileId, cfg) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('任务文件不是 JSON 对象')
  if (raw.id !== undefined && raw.id !== fileId) throw new Error(`任务 id "${String(raw.id)}" 与文件名 "${fileId}" 不一致`)
  const mode = raw.mode ?? 'goal'
  if (mode !== 'goal' && mode !== 'prompt') throw new Error(`mode 只能是 goal 或 prompt，收到 "${String(mode)}"`)
  if (typeof raw.cwd !== 'string' || !path.isAbsolute(raw.cwd)) throw new Error('cwd 必须是绝对路径')
  let cwd
  try {
    cwd = await fsp.realpath(raw.cwd)
  } catch {
    throw new Error(`cwd 不存在：${raw.cwd}`)
  }
  const roots = await Promise.all(cfg.allowedRoots.map(root => fsp.realpath(root).catch(() => root)))
  if (!roots.some(root => isInside(root, cwd))) throw new Error(`cwd 不在 allowedRoots 内：${cwd}`)

  let text
  let promptPath
  if (typeof raw.promptFile === 'string' && raw.promptFile.length > 0) {
    const candidate = path.resolve(cwd, raw.promptFile)
    try {
      promptPath = await fsp.realpath(candidate)
    } catch {
      throw new Error(`promptFile 不存在：${candidate}`)
    }
    if (!isInside(cwd, promptPath)) throw new Error(`promptFile 不在 cwd 内：${promptPath}`)
    text = await fsp.readFile(promptPath, 'utf8')
  } else if (typeof raw.prompt === 'string') {
    text = raw.prompt
  } else {
    throw new Error('需要 promptFile（相对 cwd）或 prompt（内联文本）')
  }
  if (text.trim().length === 0) throw new Error('提示词为空')

  if (raw.agentPreset !== undefined && raw.agentPreset !== null && typeof raw.agentPreset !== 'string') {
    throw new Error('agentPreset 必须是字符串或 null')
  }
  if (raw.maxGoalRounds !== undefined && (!Number.isSafeInteger(raw.maxGoalRounds) || raw.maxGoalRounds < 1)) {
    throw new Error('maxGoalRounds 必须是正整数')
  }
  if (raw.objective !== undefined && (typeof raw.objective !== 'string' || raw.objective.trim().length === 0)) {
    throw new Error('objective 必须是非空字符串')
  }
  let model
  if (raw.model !== undefined && raw.model !== null) {
    const m = raw.model
    if (typeof m !== 'object' || typeof m.provider !== 'string' || typeof m.model !== 'string') {
      throw new Error('model 需要 { provider, model, reasoningEffort? }')
    }
    model = {
      provider: m.provider,
      model: m.model,
      ...(typeof m.reasoningEffort === 'string' ? { reasoningEffort: m.reasoningEffort } : {}),
    }
  }
  if (raw.continueFrom !== undefined && raw.continueFrom !== null
    && (typeof raw.continueFrom !== 'string' || !ID_PATTERN.test(raw.continueFrom))) {
    throw new Error('continueFrom 必须是合法的任务 id')
  }
  if (raw.sessionId !== undefined && raw.sessionId !== null
    && (typeof raw.sessionId !== 'string' || !/^session-[A-Za-z0-9-]{1,100}$/.test(raw.sessionId))) {
    throw new Error('sessionId 必须形如 session-xxxx')
  }
  if (typeof raw.continueFrom === 'string' && typeof raw.sessionId === 'string') {
    throw new Error('continueFrom 和 sessionId 只能写一个')
  }
  if (raw.agentTeam !== undefined && raw.agentTeam !== null && typeof raw.agentTeam !== 'boolean') {
    throw new Error('agentTeam 必须是布尔值')
  }
  let expectReport
  if (typeof raw.expectReport === 'string' && raw.expectReport.length > 0) {
    expectReport = path.resolve(cwd, raw.expectReport)
  }
  return {
    id: fileId,
    title: typeof raw.title === 'string' && raw.title.trim().length > 0 ? raw.title.trim().slice(0, 120) : fileId,
    mode,
    cwd,
    text,
    promptPath,
    objective: typeof raw.objective === 'string' ? raw.objective.trim() : undefined,
    agentPreset: typeof raw.agentPreset === 'string' && raw.agentPreset.length > 0 ? raw.agentPreset : undefined,
    maxGoalRounds: raw.maxGoalRounds ?? cfg.defaultMaxGoalRounds,
    model,
    // 缺省打开「使用智能体团队」：DSH 新会话默认关闭，子 agent 任务板不可用
    agentTeam: raw.agentTeam !== false,
    // 续用已有会话：continueFrom 写上一轮任务 id（从它的 result.json 取 sessionId），或直接写 sessionId
    continueFrom: typeof raw.continueFrom === 'string' ? raw.continueFrom : undefined,
    reuseSessionId: typeof raw.sessionId === 'string' ? raw.sessionId : undefined,
    expectReport,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : undefined,
  }
}

/**
 * 决定目标的 objective 与是否需要先发一条完整提示词。
 *
 * goal-round-driver 每一轮都会把 objective 原样放进续行提示，长提示词直接当
 * objective 会让每轮上下文都膨胀；超过阈值时改为「先把全文作为首条用户消息发出，
 * objective 只写一句指向文件的话」。
 *
 * @param task - 规范化后的任务。
 * @param maxChars - objective 最大字符数。
 * @returns `{ objective, firstMessage }`，firstMessage 为 undefined 表示不发首条消息。
 */
export function planGoal(task, maxChars) {
  if (task.objective !== undefined) {
    return { objective: task.objective, firstMessage: task.objective === task.text.trim() ? undefined : task.text }
  }
  const text = task.text.trim()
  if (text.length <= maxChars) return { objective: text, firstMessage: undefined }
  const where = task.promptPath ?? '本会话第一条消息'
  return {
    objective: `完成 ${where} 中的全部任务（完整提示词已作为本会话第一条消息发送）。全部完成并核实后再把目标标记为完成。`,
    firstMessage: text,
  }
}

/**
 * 注册桥接：轮询 inbox、执行任务、回写 outbox。
 * @param ctx - 插件上下文。
 * @param config - profile 行里的 config。
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  const dirs = {
    inbox: path.join(cfg.root, 'inbox'),
    running: path.join(cfg.root, 'running'),
    outbox: path.join(cfg.root, 'outbox'),
    archive: path.join(cfg.root, 'archive'),
  }
  const logFile = path.join(cfg.root, 'bridge.log')
  const lockFile = path.join(cfg.root, 'bridge.lock')

  /** 正在执行的任务，按任务 id。 */
  const jobs = new Map()
  /** 同一批任务按会话 id 索引，事件回调用。 */
  const bySession = new Map()
  let stopped = false
  let lockHeld = false
  let polling = false
  let recovered = false

  /**
   * 同时写 DSH 日志和 bridge.log。
   * @param level - info / warn / error。
   * @param message - 日志正文。
   */
  function log(level, message) {
    const line = `${localIso()} [${level}] ${message}\n`
    try {
      ctx.logger?.[level === 'error' ? 'warn' : level]?.(`claude-bridge: ${message}`)
    } catch { /* 日志失败不影响桥接 */ }
    fsp.appendFile(logFile, line, 'utf8').catch(() => {})
  }

  if (!cfg.enabled) {
    ctx.logger?.info?.('claude-bridge: 已按配置关闭（enabled: false）')
    return
  }
  // 先建根目录，保证启动日志能写进 bridge.log
  try {
    mkdirSync(cfg.root, { recursive: true })
  } catch (error) {
    ctx.logger?.warn?.(`claude-bridge: 无法创建根目录 ${cfg.root}：${errorInfo(error).message}`)
  }

  /** 建好四个目录。 */
  async function ensureDirs() {
    for (const dir of Object.values(dirs)) await fsp.mkdir(dir, { recursive: true })
  }

  /**
   * 抢占或续期根目录锁，防止桌面端和测试 profile 同时处理同一个根目录。
   * @returns 是否持有锁。
   */
  async function holdLock() {
    const now = Date.now()
    const current = await readJson(lockFile)
    if (current !== undefined && current.pid !== process.pid) {
      let alive = false
      try {
        process.kill(current.pid, 0)
        alive = true
      } catch { /* 进程不存在 */ }
      const fresh = typeof current.heartbeatAt === 'number' && now - current.heartbeatAt < LOCK_STALE_MS
      if (alive && fresh) {
        if (lockHeld) log('warn', `根目录锁被进程 ${String(current.pid)} 接管，暂停领取任务`)
        lockHeld = false
        return false
      }
    }
    await writeJsonAtomic(lockFile, {
      pid: process.pid,
      startedAt: current?.pid === process.pid ? current.startedAt : now,
      heartbeatAt: now,
    })
    if (!lockHeld) log('info', `持有根目录锁 pid=${String(process.pid)} root=${cfg.root}`)
    lockHeld = true
    return true
  }

  /**
   * 把文件移进 archive/，重名时加时间戳。
   * @param from - 源路径。
   * @param baseName - 归档文件名。
   */
  async function archiveFile(from, baseName) {
    let target = path.join(dirs.archive, baseName)
    try {
      await fsp.access(target)
      target = path.join(dirs.archive, `${Date.now()}-${baseName}`)
    } catch { /* 不重名 */ }
    try {
      await fsp.rename(from, target)
    } catch (error) {
      if (error?.code !== 'ENOENT') log('warn', `归档 ${from} 失败：${errorInfo(error).message}`)
    }
  }

  /**
   * 取会话当前的活 Agent；会话被卸载时重新激活。
   * @param job - 任务状态。
   * @param reactivate - 不在内存时是否重新激活。
   * @returns Agent 或 undefined。
   */
  async function agentOf(job, reactivate) {
    const live = ctx.agents.get(job.sessionId)
    if (live !== undefined) return live
    if (!reactivate) return undefined
    const resolved = await ctx.sessionController.resolveAgent(job.sessionId)
    if ('error' in resolved) throw resolved.error
    return resolved.agent
  }

  /**
   * 生成状态快照（status.json 的内容）。
   * @param job - 任务状态。
   * @param extra - 额外字段。
   * @returns 状态对象。
   */
  function snapshot(job, extra = {}) {
    return {
      id: job.id,
      title: job.title,
      mode: job.mode,
      state: job.finished ? 'finished' : 'running',
      sessionId: job.sessionId ?? null,
      cwd: job.cwd,
      phase: job.goal?.phase ?? null,
      activation: job.goal?.activation ?? null,
      goalId: job.goal?.id ?? job.goalId ?? null,
      roundsStarted: job.goal?.roundsStarted ?? 0,
      maxGoalRounds: job.goal?.maxGoalRounds ?? (job.mode === 'goal' ? job.maxGoalRounds : null),
      blocker: job.goal?.blockedReason ?? null,
      agentStatus: job.agentStatus ?? null,
      agentTeam: job.agentTeam ?? null,
      messagesSent: job.messagesSent,
      reusedSession: job.reusedSession,
      eventOffset: job.eventOffset,
      lastMessageAt: job.lastMessageAt === undefined ? null : localIso(job.lastMessageAt),
      lastMessageMode: job.lastMessageMode ?? null,
      turnsEnded: job.turnsEnded,
      lastTurnEnd: job.lastTurnEnd ?? null,
      tokens: { ...job.tokens },
      lastAssistantPreview: truncate(job.lastAssistantText ?? '', 300),
      note: job.note ?? null,
      ownerPid: process.pid,
      startedAt: localIso(job.startedAt),
      updatedAt: localIso(),
      ...extra,
    }
  }

  /**
   * 状态有变化才覆盖写 status.json（updatedAt 不算变化）。
   * @param job - 任务状态。
   * @param force - 不比较直接写。
   */
  async function writeStatus(job, force = false) {
    const value = snapshot(job)
    const { updatedAt: _ignored, ...comparable } = value
    const key = JSON.stringify(comparable)
    if (!force && key === job.lastStatusKey) return
    job.lastStatusKey = key
    try {
      await writeJsonAtomic(path.join(dirs.outbox, `${job.id}.status.json`), value)
    } catch (error) {
      log('warn', `写 ${job.id}.status.json 失败：${errorInfo(error).message}`)
    }
  }

  /**
   * 会话日志里补读最后一条助手消息与 token（插件中途接手时用）。
   * @param job - 任务状态。
   * @param agent - 会话 Agent。
   */
  function backfillFromLog(job, agent) {
    const session = agent?.session
    if (typeof session?.ownEvents !== 'function') return
    try {
      const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      let last
      let turns = 0
      let lastTurnEnd
      let index = 0
      for (const event of session.ownEvents()) {
        // 续用会话时只统计本任务开始之后的事件
        if (index++ < (job.eventOffset ?? 0)) continue
        if (event.type === 'assistant/message') {
          const usage = event.data?.usage
          if (usage !== undefined) {
            tokens.input += usage.inputTokens ?? 0
            tokens.output += usage.outputTokens ?? 0
            tokens.cacheRead += usage.cacheReadTokens ?? 0
            tokens.cacheWrite += usage.cacheWriteTokens ?? 0
          }
          const text = assistantText(event.data?.message)
          if (text.length > 0) last = text
        } else if (event.type === 'turn/end') {
          turns += 1
          lastTurnEnd = event.data?.reason
        }
      }
      job.tokens = tokens
      if (last !== undefined) job.lastAssistantText = last
      if (job.mode === 'goal') {
        job.turnsEnded = turns
        if (lastTurnEnd !== undefined) job.lastTurnEnd = lastTurnEnd
      }
    } catch (error) {
      log('warn', `补读 ${job.id} 会话日志失败：${errorInfo(error).message}`)
    }
  }

  /**
   * 结束任务：写 result.json、最终 status、归档任务文件。
   * @param job - 任务状态。
   * @param outcome - complete / blocked / cancelled / stalled / error。
   * @param detail - `{ blocker?, note? }`。
   */
  async function finish(job, outcome, detail = {}) {
    if (job.finished) return
    job.finished = true
    // 过程性提示（如「等待本轮收尾」）不带进最终结果
    job.note = detail.note
    clearTimeout(job.tickTimer)
    const finishedAt = Date.now()
    let report = null
    if (job.expectReport !== undefined) {
      try {
        const stat = await fsp.stat(job.expectReport)
        report = {
          path: job.expectReport,
          exists: true,
          mtime: localIso(stat.mtimeMs),
          updatedSinceStart: stat.mtimeMs >= job.startedAt,
          bytes: stat.size,
        }
      } catch {
        report = { path: job.expectReport, exists: false, mtime: null, updatedSinceStart: false, bytes: 0 }
      }
    }
    const result = {
      id: job.id,
      title: job.title,
      mode: job.mode,
      outcome,
      sessionId: job.sessionId ?? null,
      cwd: job.cwd,
      goalId: job.goal?.id ?? job.goalId ?? null,
      phase: job.goal?.phase ?? null,
      blocker: detail.blocker ?? job.goal?.blockedReason ?? null,
      note: job.note ?? null,
      roundsStarted: job.goal?.roundsStarted ?? 0,
      maxGoalRounds: job.mode === 'goal' ? (job.goal?.maxGoalRounds ?? job.maxGoalRounds) : null,
      turnsEnded: job.turnsEnded,
      lastTurnEnd: job.lastTurnEnd ?? null,
      startedAt: localIso(job.startedAt),
      finishedAt: localIso(finishedAt),
      durationSec: Math.round((finishedAt - job.startedAt) / 1000),
      report,
      tokens: { ...job.tokens },
      lastAssistantMessage: truncate(job.lastAssistantText ?? '', cfg.lastMessageMaxChars),
    }
    try {
      await writeJsonAtomic(path.join(dirs.outbox, `${job.id}.result.json`), result)
    } catch (error) {
      log('error', `写 ${job.id}.result.json 失败：${errorInfo(error).message}`)
    }
    await writeStatus(job, true)
    await archiveFile(path.join(dirs.running, `${job.id}${TASK_SUFFIX}`), `${job.id}${TASK_SUFFIX}`)
    jobs.delete(job.id)
    if (job.sessionId !== undefined) bySession.delete(job.sessionId)
    log('info', `任务 ${job.id} 结束：${outcome}${job.note ? `（${job.note}）` : ''} rounds=${String(result.roundsStarted)} session=${String(job.sessionId)}`)
    if (!stopped) setTimeout(() => { void poll() }, 0)
  }

  /**
   * 合并多次触发，稍后跑一次 tick。
   * @param job - 任务状态。
   * @param delay - 延迟毫秒。
   */
  function scheduleTick(job, delay = 200) {
    if (job.finished || stopped) return
    clearTimeout(job.tickTimer)
    job.tickTimer = setTimeout(() => { void tick(job) }, delay)
  }

  /**
   * 检查一个任务的进度，必要时结束它。
   * @param job - 任务状态。
   */
  async function tick(job) {
    if (job.finished || stopped || job.sessionId === undefined || !job.ready) return
    if (job.ticking) {
      scheduleTick(job, 500)
      return
    }
    job.ticking = true
    try {
      await tickOnce(job)
    } catch (error) {
      log('warn', `检查任务 ${job.id} 出错：${errorInfo(error).message}`)
    } finally {
      job.ticking = false
    }
    if (!job.finished && !stopped) scheduleTick(job, cfg.tickMs)
  }

  /**
   * tick 的主体：读目标 / Agent 状态，判断是否结束，写 status。
   * @param job - 任务状态。
   */
  async function tickOnce(job) {
    const now = Date.now()
    const agent = await agentOf(job, false)
    if (agent === undefined) {
      job.agentStatus = 'unloaded'
      job.unloadedSince ??= now
      if (now - job.unloadedSince > cfg.stalledTimeoutMinutes * 60_000) {
        await finish(job, 'stalled', { note: '会话已被卸载（可能在桌面端归档或关闭）' })
        return
      }
      await writeStatus(job)
      return
    }
    job.unloadedSince = undefined
    job.agentStatus = agent.status
    const idle = agent.status === 'idle'

    if (job.mode === 'prompt') {
      if (idle && job.turnsEnded > 0) {
        const kind = job.lastTurnEnd?.kind
        if (kind === 'completed') await finish(job, 'complete')
        else if (kind === 'aborted') await finish(job, 'cancelled', { note: job.cancelRequested ? 'Claude 请求取消' : '本轮被中止' })
        else await finish(job, 'error', { blocker: { code: `turn-${String(kind)}`, message: JSON.stringify(job.lastTurnEnd) } })
        return
      }
      if (job.cancelRequested && idle) {
        await finish(job, 'cancelled', { note: 'Claude 请求取消' })
        return
      }
      if (idle && job.turnsEnded === 0 && now - job.promptedAt > cfg.stalledTimeoutMinutes * 60_000) {
        await finish(job, 'stalled', { note: '消息发出后一直没有开始执行' })
        return
      }
      await writeStatus(job)
      return
    }

    let view
    try {
      view = ctx.goals.get(agent)
    } catch (error) {
      job.note = `读取目标失败：${errorInfo(error).message}`
      await writeStatus(job)
      return
    }
    if (view === undefined) {
      await finish(job, 'cancelled', { note: '目标已被清除' })
      return
    }
    if (job.goalId !== undefined && view.id !== job.goalId) {
      job.goal = view
      await finish(job, 'cancelled', { note: `目标被替换为 ${view.id}` })
      return
    }
    job.goal = view
    job.goalId = view.id

    switch (view.phase) {
      case 'complete':
        if (idle) {
          await finish(job, 'complete')
          return
        }
        job.note = '目标已标记完成，等待本轮收尾'
        break
      case 'blocked':
        if (idle) {
          await finish(job, 'blocked', { blocker: view.blockedReason ?? null })
          return
        }
        job.note = '目标已阻塞，等待本轮收尾'
        break
      case 'paused':
        job.stalledSince = undefined
        job.pausedSince ??= now
        if (job.cancelRequested && idle) {
          await finish(job, 'cancelled', { note: 'Claude 请求取消' })
          return
        }
        if (now - job.pausedSince > cfg.pausedTimeoutMinutes * 60_000) {
          await finish(job, 'cancelled', { note: `目标暂停超过 ${String(cfg.pausedTimeoutMinutes)} 分钟` })
          return
        }
        job.note = `目标已暂停（${localIso(job.pausedSince)} 起）`
        break
      default: {
        job.pausedSince = undefined
        if (view.activation === 'disarmed' && idle) {
          job.stalledSince ??= now
          const reason = job.lastTurnEnd !== undefined && job.lastTurnEnd.kind !== 'completed'
            ? `，上一轮结束原因 ${JSON.stringify(job.lastTurnEnd)}`
            : ''
          if (now - job.stalledSince > cfg.stalledTimeoutMinutes * 60_000) {
            await finish(job, 'stalled', { note: `目标 active 但自动续行已解除（disarmed）超过 ${String(cfg.stalledTimeoutMinutes)} 分钟${reason}` })
            return
          }
          job.note = `自动续行已解除（disarmed，${localIso(job.stalledSince)} 起）${reason}；可在桌面端恢复目标`
        } else {
          job.stalledSince = undefined
          job.note = undefined
        }
      }
    }
    await writeStatus(job)
  }

  /**
   * 处理 Claude 的取消请求。
   * @param job - 任务状态。
   */
  async function requestCancel(job) {
    job.cancelRequested = true
    log('info', `收到取消请求：${job.id}`)
    if (job.sessionId === undefined || !job.ready) return
    try {
      const agent = await agentOf(job, false)
      if (agent === undefined) {
        await finish(job, 'cancelled', { note: 'Claude 请求取消（会话不在内存）' })
        return
      }
      if (job.mode === 'goal') {
        const view = ctx.goals.get(agent)
        if (view?.phase === 'active') ctx.goals.pause(agent, { id: view.id, revision: view.revision })
        else if (view !== undefined && agent.status === 'idle') {
          await finish(job, 'cancelled', { note: `Claude 请求取消（目标 phase=${view.phase}）` })
          return
        }
      } else if (agent.status === 'running') {
        agent.cancel({ kind: 'user' })
      }
    } catch (error) {
      log('warn', `取消 ${job.id} 时出错：${errorInfo(error).message}`)
    }
    scheduleTick(job)
  }

  /**
   * 新建任务状态对象。
   * @param task - 规范化后的任务（或恢复时的部分字段）。
   * @returns job。
   */
  /**
   * 打开根会话的「使用智能体团队」。宿主没有该服务或调用失败只记警告，不影响任务。
   * @param job - 任务状态，结果写到 job.agentTeam（true / false / 'unavailable' / 'error'）。
   * @param agent - 根会话的 live Agent。
   */
  async function enableTeam(job, agent) {
    const teams = ctx.get('agentTeams')
    if (teams === undefined) {
      job.agentTeam = 'unavailable'
      log('warn', `任务 ${job.id} 未打开团队模式：宿主没有 agentTeams 服务`)
      return
    }
    try {
      await teams.setEnabled(agent, true, AbortSignal.timeout(30_000))
      job.agentTeam = teams.isEnabled(agent) === true
      log('info', `任务 ${job.id} 团队模式 ${job.agentTeam ? '已打开' : '打开后读回仍为关闭'}`)
    } catch (error) {
      job.agentTeam = 'error'
      log('warn', `任务 ${job.id} 打开团队模式失败：${errorInfo(error).message}`)
    }
  }

  /**
   * 把 `inbox/<id>.message.md` 以 queue 方式发进任务会话，发完归档。
   * 任务还在 inbox 排队时先不动，等它开始后再发；任务不存在或已结束时归档为 rejected。
   * @param id - 任务 id。
   * @param file - 消息文件路径。
   * @param names - 本次轮询看到的 inbox 文件名。
   */
  async function deliverMessage(id, file, names) {
    const job = jobs.get(id)
    if (job === undefined && names.includes(`${id}${TASK_SUFFIX}`)) return
    if (job !== undefined && !job.finished && !job.ready) return
    const stamp = Date.now()
    if (job === undefined || job.finished || job.sessionId === undefined) {
      log('warn', `追加消息 ${id} 被拒：任务${job === undefined ? '不存在' : '已结束'}`)
      await archiveFile(file, `${id}.message-${String(stamp)}.rejected.md`)
      return
    }
    let text
    try {
      text = await fsp.readFile(file, 'utf8')
    } catch (error) {
      log('warn', `读追加消息 ${id} 失败：${errorInfo(error).message}`)
      return
    }
    if (text.trim().length === 0 || text.length > MESSAGE_MAX_CHARS) {
      log('warn', `追加消息 ${id} 被拒：内容为空或超过 ${String(MESSAGE_MAX_CHARS)} 字符`)
      await archiveFile(file, `${id}.message-${String(stamp)}.rejected.md`)
      return
    }
    try {
      // Agent 正在跑：用 steer 插进当前这一轮（下一步就能看到）；空闲：用 queue 立即开一轮。
      // DeepSeek 常常整个任务只跑一轮，用 queue 会排到几小时后才送达。
      const live = await agentOf(job, true)
      let mode = live?.status === 'running' ? 'steer' : 'queue'
      try {
        await sendText(job, text, mode)
      } catch (error) {
        if (mode !== 'steer') throw error
        // 刚好这一轮结束、不再接受插队时退回排队
        log('warn', `任务 ${id} 插队失败，改为排队：${errorInfo(error).message}`)
        mode = 'queue'
        await sendText(job, text, mode)
      }
      job.lastMessageMode = mode
      job.messagesSent += 1
      job.lastMessageAt = stamp
      job.note = `已追加第 ${String(job.messagesSent)} 条消息`
      log('info', `任务 ${id} 已追加消息（${String(text.length)} 字符，${mode === 'steer' ? '插队' : '排队'}）`)
      await archiveFile(file, `${id}.message-${String(stamp)}.md`)
      scheduleTick(job, 1_000)
    } catch (error) {
      log('warn', `任务 ${id} 追加消息失败，下次轮询重试：${errorInfo(error).message}`)
    }
  }

  /**
   * 给任务会话发一条用户消息：queue 排在当前轮之后（空闲时立即开一轮），steer 插进正在跑的这一轮。
   * @param job - 任务状态。
   * @param text - 消息全文。
   */
  async function sendText(job, text, mode = 'queue') {
    await ctx.sessionController.prompt({
      requestId: `claude-bridge-${job.id}-${randomUUID()}`,
      sessionId: job.sessionId,
      mode,
      content: [{ type: 'text', text }],
    }, AbortSignal.timeout(120_000))
    job.promptedAt = Date.now()
  }

  function newJob(task) {
    return {
      id: task.id,
      title: task.title,
      mode: task.mode,
      cwd: task.cwd,
      maxGoalRounds: task.maxGoalRounds,
      expectReport: task.expectReport,
      agentTeam: undefined,
      messagesSent: 0,
      lastMessageAt: undefined,
      reusedSession: false,
      eventOffset: 0,
      startedAt: Date.now(),
      sessionId: undefined,
      goalId: undefined,
      goal: undefined,
      agentStatus: undefined,
      turnsEnded: 0,
      lastTurnEnd: undefined,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      lastAssistantText: undefined,
      note: undefined,
      ready: false,
      finished: false,
      cancelRequested: false,
      promptedAt: Date.now(),
      lastStatusKey: undefined,
      tickTimer: undefined,
      ticking: false,
      pausedSince: undefined,
      stalledSince: undefined,
      unloadedSince: undefined,
    }
  }

  /**
   * 决定要续用的会话 id；不续用时返回 undefined。
   * @param task - 规范化后的任务。
   * @returns 会话 id。
   * @throws 上一轮没有 sessionId、上一轮还在跑、或会话正被别的任务占用时抛出。
   */
  async function resolveReuseSession(task) {
    let sessionId = task.reuseSessionId
    if (task.continueFrom !== undefined) {
      const prev = jobs.get(task.continueFrom)
      if (prev !== undefined && !prev.finished) throw new Error(`上一轮任务 ${task.continueFrom} 还在运行，不能续用它的会话`)
      const result = await readJson(path.join(dirs.outbox, `${task.continueFrom}.result.json`))
      sessionId = result?.sessionId ?? undefined
      if (typeof sessionId !== 'string') throw new Error(`找不到任务 ${task.continueFrom} 的 result.json 或其中没有 sessionId`)
    }
    if (sessionId === undefined) return undefined
    const busy = bySession.get(sessionId)
    if (busy !== undefined && !busy.finished) throw new Error(`会话 ${sessionId} 正被任务 ${busy.id} 使用`)
    return sessionId
  }

  /**
   * 数一个会话已有多少条自身事件（续用时用来跳过旧轮次的 token 与消息）。
   * @param agent - 会话的 live Agent。
   * @returns 事件条数。
   */
  function countEvents(agent) {
    const session = agent?.session
    if (typeof session?.ownEvents !== 'function') return 0
    let n = 0
    for (const _ of session.ownEvents()) n += 1
    return n
  }

  /**
   * 续用会话前处理旧目标：已完成的可直接被新目标替换；未完成但没在自动续行的先 clear；
   * 还在自动续行（active + armed）的拒绝，避免两个任务抢同一会话。
   * @param job - 任务状态。
   * @param agent - 会话的 live Agent。
   */
  async function releaseOldGoal(job, agent) {
    if (job.mode !== 'goal') return
    const view = ctx.goals.get(agent)
    if (view === undefined || view.phase === 'complete') return
    if (view.phase === 'active' && view.activation === 'armed') {
      throw new Error(`会话 ${job.sessionId} 的目标 ${view.id} 仍在自动续行，不能续用`)
    }
    if (typeof ctx.goals.clear !== 'function') throw new Error('宿主 goals 服务没有 clear，无法替换未完成的旧目标')
    ctx.goals.clear(agent, { id: view.id, revision: view.revision })
    log('info', `任务 ${job.id} 续用会话前清除旧目标 ${view.id}（phase=${view.phase}）`)
  }

  /**
   * 执行一个已领取的任务：建会话、改标题、建目标或发消息。
   * @param job - 任务状态。
   * @param task - 规范化后的任务。
   */
  async function launch(job, task) {
    const reuseId = await resolveReuseSession(task)
    if (reuseId !== undefined) {
      job.sessionId = reuseId
      job.reusedSession = true
      bySession.set(job.sessionId, job)
      const old = await agentOf(job, true)
      job.eventOffset = countEvents(old)
      await releaseOldGoal(job, old)
      log('info', `任务 ${job.id} 续用会话 ${job.sessionId}（跳过已有 ${String(job.eventOffset)} 条事件）`)
    } else {
      const created = await ctx.sessionController.create({
        cwd: task.cwd,
        ...(task.agentPreset === undefined ? {} : { agentPreset: task.agentPreset }),
      })
      job.sessionId = created.sessionId
      bySession.set(job.sessionId, job)
      log('info', `任务 ${job.id} 新建会话 ${job.sessionId}（cwd=${task.cwd}${created.agentPreset ? ` preset=${created.agentPreset}` : ''}）`)
    }
    await writeStatus(job, true)

    // 与 schedule 一样，把会话挂到 cwd 对应的工作区，桌面端侧栏归到该工作区下（续用的会话已经挂过）
    const registry = reuseId === undefined ? ctx.get('workspaceRegistry') : undefined
    if (registry !== undefined) {
      try {
        await (await registry.resolveByPath(task.cwd))?.attachSession(job.sessionId)
      } catch (error) {
        log('warn', `会话 ${job.sessionId} 挂到工作区失败：${errorInfo(error).message}`)
      }
    }

    const agent = await agentOf(job, true)
    job.agentStatus = agent.status

    // 只给新建的会话设标题；续用的会话保留用户原来的标题，不改名
    const titles = reuseId === undefined ? ctx.get('sessionTitle') : undefined
    if (reuseId !== undefined) log('info', `任务 ${job.id} 续用会话，保留原标题`)
    if (titles !== undefined) {
      try {
        titles.rename(agent.session, task.title)
      } catch (error) {
        log('warn', `会话改名失败：${errorInfo(error).message}`)
      }
    }

    if (task.model !== undefined) {
      const selected = await ctx.sessionController.selectModel({ sessionId: job.sessionId, ...task.model })
      log('info', `任务 ${job.id} 选用模型 ${JSON.stringify(selected?.selected ?? task.model)}`)
    }

    if (task.agentTeam) await enableTeam(job, agent)

    const send = text => sendText(job, text)

    if (task.mode === 'prompt') {
      await send(task.text)
      log('info', `任务 ${job.id} 已发送消息（${String(task.text.length)} 字符）`)
    } else {
      const plan = planGoal(task, cfg.objectiveMaxChars)
      // 先发首条消息再建目标：Agent 正在跑首轮时 round-driver 不会插队，首轮结束后自动开第 1 个目标轮
      if (plan.firstMessage !== undefined) {
        await send(plan.firstMessage)
        log('info', `任务 ${job.id} 已发送首条消息（${String(plan.firstMessage.length)} 字符）`)
      }
      const live = await agentOf(job, true)
      const view = ctx.goals.create(live, { objective: plan.objective, maxGoalRounds: task.maxGoalRounds })
      job.goal = view
      job.goalId = view.id
      log('info', `任务 ${job.id} 已建目标 ${view.id}（maxGoalRounds=${String(view.maxGoalRounds)}，activation=${view.activation}）`)
    }
    job.ready = true
    await writeStatus(job, true)
    scheduleTick(job, 1_000)
  }

  /**
   * 领取并启动 inbox 里的一个任务文件。
   * @param fileName - inbox 中的文件名。
   */
  async function claim(fileName) {
    const id = fileName.slice(0, -TASK_SUFFIX.length)
    const inboxPath = path.join(dirs.inbox, fileName)
    if (!ID_PATTERN.test(id)) {
      log('error', `任务文件名不合法，已归档：${fileName}`)
      await archiveFile(inboxPath, `invalid-${Date.now()}-${fileName.replace(/[^A-Za-z0-9._-]/g, '_')}`)
      return
    }
    if (jobs.has(id)) return
    const exists = await fsp.access(path.join(dirs.outbox, `${id}.result.json`)).then(() => true, () => false)
    const runningExists = await fsp.access(path.join(dirs.running, fileName)).then(() => true, () => false)
    if (exists || runningExists) {
      log('error', `任务 id ${id} 已有结果或正在执行，重复任务已归档为 ${id}.duplicate${TASK_SUFFIX}`)
      await archiveFile(inboxPath, `${id}.duplicate-${Date.now()}${TASK_SUFFIX}`)
      return
    }
    const runningPath = path.join(dirs.running, fileName)
    try {
      await fsp.rename(inboxPath, runningPath)
    } catch {
      return // 已被别处领走
    }
    const raw = await readJson(runningPath)
    const job = newJob({ id, title: typeof raw?.title === 'string' ? raw.title : id, mode: raw?.mode ?? 'goal', cwd: raw?.cwd ?? null, maxGoalRounds: raw?.maxGoalRounds })
    jobs.set(id, job)
    let task
    try {
      if (raw === undefined) throw new Error('任务文件不是合法 JSON')
      task = await validateTask(raw, id, cfg)
    } catch (error) {
      log('error', `任务 ${id} 校验失败：${errorInfo(error).message}`)
      await finish(job, 'error', { blocker: { code: 'invalid-task', message: errorInfo(error).message } })
      return
    }
    Object.assign(job, newJob(task), { startedAt: job.startedAt })
    log('info', `领取任务 ${id}（mode=${task.mode}，title=${task.title}）`)
    try {
      await launch(job, task)
    } catch (error) {
      log('error', `任务 ${id} 启动失败：${errorInfo(error).message}`)
      await finish(job, 'error', { blocker: { ...errorInfo(error), code: 'launch-failed' } })
    }
  }

  /**
   * 插件启动时接手 running/ 里上次没跑完的任务。
   */
  async function recover() {
    let names = []
    try {
      names = (await fsp.readdir(dirs.running)).filter(item => item.endsWith(TASK_SUFFIX))
    } catch { /* 目录还不存在 */ }
    for (const fileName of names) {
      const id = fileName.slice(0, -TASK_SUFFIX.length)
      if (jobs.has(id)) continue
      const raw = await readJson(path.join(dirs.running, fileName))
      const status = await readJson(path.join(dirs.outbox, `${id}.status.json`))
      const job = newJob({
        id,
        title: status?.title ?? raw?.title ?? id,
        mode: status?.mode ?? raw?.mode ?? 'goal',
        cwd: status?.cwd ?? raw?.cwd ?? null,
        maxGoalRounds: raw?.maxGoalRounds,
        expectReport: typeof raw?.expectReport === 'string' && typeof raw?.cwd === 'string'
          ? path.resolve(raw.cwd, raw.expectReport)
          : undefined,
      })
      const startedAt = Date.parse(status?.startedAt ?? '')
      if (Number.isFinite(startedAt)) job.startedAt = startedAt
      jobs.set(id, job)
      if (typeof status?.sessionId !== 'string') {
        await finish(job, 'error', { blocker: { code: 'interrupted', message: 'DSH 在任务建好会话前退出' } })
        continue
      }
      job.sessionId = status.sessionId
      job.goalId = status.goalId ?? undefined
      job.reusedSession = status.reusedSession === true
      job.eventOffset = Number.isSafeInteger(status.eventOffset) ? status.eventOffset : 0
      bySession.set(job.sessionId, job)
      try {
        const agent = await agentOf(job, true)
        backfillFromLog(job, agent)
        if (raw?.agentTeam !== false) await enableTeam(job, agent)
        if (job.mode === 'goal') {
          const view = ctx.goals.get(agent)
          if (cfg.resumeOnRestart && view !== undefined && view.id === job.goalId
            && view.phase === 'active' && view.activation === 'disarmed') {
            const resumed = ctx.goals.resume(agent, { id: view.id, revision: view.revision })
            log('info', `任务 ${id} 重启后恢复目标自动续行（revision ${String(resumed.revision)}）`)
          }
        }
        job.ready = true
        job.note = '插件重启后接手'
        log('info', `接手未完成任务 ${id}（session=${job.sessionId}）`)
        scheduleTick(job, 1_000)
      } catch (error) {
        await finish(job, 'error', { blocker: { ...errorInfo(error), code: 'recover-failed' } })
      }
    }
  }

  /**
   * 一次轮询：续锁、处理取消、转发追加消息、领取新任务。
   */
  async function poll() {
    if (polling || stopped) return
    polling = true
    try {
      await ensureDirs()
      if (!(await holdLock())) return
      if (!recovered) {
        recovered = true
        await recover()
      }
      const names = await fsp.readdir(dirs.inbox)
      for (const fileName of names.filter(item => item.endsWith(CANCEL_SUFFIX))) {
        const id = fileName.slice(0, -CANCEL_SUFFIX.length)
        const job = jobs.get(id)
        const cancelPath = path.join(dirs.inbox, fileName)
        if (job !== undefined) {
          await requestCancel(job)
        } else if (names.includes(`${id}${TASK_SUFFIX}`)) {
          // 还没开始的任务直接作废
          const pending = newJob({ id, title: id, mode: 'goal', cwd: null })
          jobs.set(id, pending)
          await fsp.rename(path.join(dirs.inbox, `${id}${TASK_SUFFIX}`), path.join(dirs.running, `${id}${TASK_SUFFIX}`)).catch(() => {})
          await finish(pending, 'cancelled', { note: '开始前被 Claude 取消' })
        }
        await archiveFile(cancelPath, `${id}.cancel-${Date.now()}`)
      }
      for (const fileName of names.filter(item => item.endsWith(MESSAGE_SUFFIX)).sort()) {
        await deliverMessage(fileName.slice(0, -MESSAGE_SUFFIX.length), path.join(dirs.inbox, fileName), names)
      }
      const candidates = []
      for (const fileName of names.filter(item => item.endsWith(TASK_SUFFIX))) {
        const id = fileName.slice(0, -TASK_SUFFIX.length)
        if (jobs.has(id)) continue
        const file = path.join(dirs.inbox, fileName)
        const stat = await fsp.stat(file).catch(() => undefined)
        if (stat === undefined) continue
        const raw = await readJson(file)
        const created = Date.parse(raw?.createdAt ?? '')
        candidates.push({ fileName, order: Number.isFinite(created) ? created : stat.mtimeMs })
      }
      candidates.sort((a, b) => a.order - b.order || a.fileName.localeCompare(b.fileName))
      for (const { fileName } of candidates) {
        if (stopped || jobs.size >= cfg.maxConcurrent) break
        await claim(fileName)
      }
    } catch (error) {
      log('warn', `轮询出错：${errorInfo(error).message}`)
    } finally {
      polling = false
    }
  }

  // 事件：把会话日志里的助手消息、token、turn 结束同步进任务状态
  ctx.on('session/event', (session, event) => {
    const job = bySession.get(session?.id)
    if (job === undefined || job.finished) return
    if (event.type === 'assistant/message') {
      const usage = event.data?.usage
      if (usage !== undefined) {
        job.tokens.input += usage.inputTokens ?? 0
        job.tokens.output += usage.outputTokens ?? 0
        job.tokens.cacheRead += usage.cacheReadTokens ?? 0
        job.tokens.cacheWrite += usage.cacheWriteTokens ?? 0
      }
      const text = assistantText(event.data?.message)
      if (text.length > 0) job.lastAssistantText = text
      scheduleTick(job, 1_000)
    } else if (event.type === 'turn/end') {
      job.turnsEnded += 1
      job.lastTurnEnd = event.data?.reason
      scheduleTick(job)
    }
  })
  ctx.on('goal/changed', ({ agent }) => {
    const job = bySession.get(agent?.id)
    if (job !== undefined) scheduleTick(job)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    const job = bySession.get(agent?.id)
    if (job === undefined) return
    job.agentStatus = status
    scheduleTick(job)
  })

  ctx.effect(() => {
    void poll()
    const timer = setInterval(() => { void poll() }, cfg.pollMs)
    log('info', `已启动：root=${cfg.root} pollMs=${String(cfg.pollMs)} maxConcurrent=${String(cfg.maxConcurrent)}`)
    return () => {
      stopped = true
      clearInterval(timer)
      for (const job of jobs.values()) clearTimeout(job.tickTimer)
      // 释放锁，让别的进程立即接手；running/ 里的任务留给下次启动接手
      if (lockHeld) {
        readJson(lockFile).then((current) => {
          if (current?.pid === process.pid) return fsp.rm(lockFile, { force: true })
          return undefined
        }).catch(() => {})
      }
      log('info', '已停止')
    }
  })
}
