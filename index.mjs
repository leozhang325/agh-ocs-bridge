const TOOL_NAME = 'agh_ocs_answer'
const VERSION = '1.4.3'
const DEFAULT_PROVIDER = 'deepseek-account'
const DEFAULT_MODEL = 'deepseek-flash'
const DEFAULT_REASONING_EFFORT = 'low'
const DEFAULT_MAX_TOKENS = 512
const DEFAULT_TIMEOUT_MS = 90000
const SYSTEM_PROMPT = `你是网课考试答题助手，唯一任务是给出答案。只输出答案本身，不要解释，不要标点，不要换行，不要复述题目。
规则：
1. 单选题：只输出一个选项字母，例如 A。
2. 判断题：只输出「对」或「错」。
3. 多选题：只输出全部正确选项的字母，按字母顺序连续拼接，例如 ABD。
4. 填空题、简答题：只输出需要填写的内容本身；如果有多个空，用 ### 分隔。
5. 必须尽力判断并给出最可能的答案；只有题目文本为空或完全无法辨认时才输出 UNKNOWN。`

const TYPE_LABEL = {
  single: '单选题',
  multiple: '多选题',
  judgement: '判断题',
  completion: '填空题/简答题'
}

const parameters = {
  type: 'object',
  properties: {
    title: { type: 'string', description: '题目文本' },
    question: { type: 'string', description: '题目文本，title 的别名' },
    q: { type: 'string', description: '题目文本，title 的别名' },
    text: { type: 'string', description: '题目文本，title 的别名' },
    options: { type: 'string', description: '选项文本，单项一行或按原样传入' },
    o: { type: 'string', description: '选项文本，options 的别名' },
    type: { type: 'string', enum: ['single', 'multiple', 'judgement', 'completion'], description: '题型' },
    t: { type: 'string', description: '题型，type 的别名' },
    provider: { type: 'string', description: '临时模型路由' },
    model: { type: 'string', description: '临时模型 id' },
    reasoningEffort: { type: 'string', description: '临时推理档位' },
    systemPrompt: { type: 'string', description: '临时覆盖系统提示词' },
    debug: { type: 'boolean', description: '为 true 时在结果里附带原始文本' },
    token: { type: 'string', description: '访问口令，保留字段以兼容原请求' }
  },
  additionalProperties: false
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function normalizeInput(input) {
  const source = input && typeof input === 'object' ? input : {}
  return {
    title: pickString(source.title, source.question, source.q, source.text),
    options: pickString(source.options, source.o),
    type: pickString(source.type, source.t)
  }
}

function buildPrompt(question) {
  const typeLabel = TYPE_LABEL[question.type] || question.type || '未标注'
  const lines = [
    `题型：${typeLabel}`,
    `题目：${question.title}`
  ]
  if (question.options) lines.push(`选项：\n${question.options}`)
  lines.push('请只输出答案本身。')
  return lines.join('\n')
}

function textResult(text, isError = false) {
  const result = { content: [{ type: 'text', text: String(text || '') }] }
  if (isError) result.isError = true
  return result
}

async function streamAnswer(ctx, question, input, signal) {
  const llm = ctx && ctx.llm
  if (!llm || typeof llm.stream !== 'function') return undefined
  const provider = input.provider || DEFAULT_PROVIDER
  const model = input.model || DEFAULT_MODEL
  const reasoningEffort = input.reasoningEffort || DEFAULT_REASONING_EFFORT
  const system = input.systemPrompt || SYSTEM_PROMPT
  let text = ''
  const stream = llm.stream({
    provider: String(provider),
    model: String(model),
    ...(reasoningEffort ? { reasoningEffort: String(reasoningEffort) } : {}),
    system: String(system),
    messages: [{ role: 'user', content: [{ type: 'text', text: buildPrompt(question) }] }],
    maxTokens: DEFAULT_MAX_TOKENS,
    signal
  })
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
    } else if (chunk.type === 'finish' && chunk.reason) {
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
        const failure = chunk.reason.failure || {}
        throw new Error(failure.message || chunk.reason.kind)
      }
    }
  }
  return text.trim()
}

async function execute(ctx, rawInput) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {}
  const question = normalizeInput(input)
  if (!question.title) {
    return textResult('题目为空：请在 title（或 question/q/text）里提供题目内容。')
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const timeout = setTimeout(() => {
    if (controller) controller.abort()
  }, DEFAULT_TIMEOUT_MS)
  try {
    const answer = await streamAnswer(ctx, question, input, controller ? controller.signal : undefined)
    if (!answer) {
      return textResult(`已收到题目，但当前 AGH 模型接口不可用，无法生成答案。题目：${question.title}`)
    }
    if (input.debug) {
      return textResult(JSON.stringify({ answer, raw: answer, question }, null, 2))
    }
    return textResult(answer)
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    return textResult(`答题服务暂不可用：${message}`)
  } finally {
    clearTimeout(timeout)
  }
}

export function apply(ctx) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return
  ctx.tools.register({
    name: TOOL_NAME,
    description: '向当前 AGH 模型询问 OCS 网课题目的答案。空题目会返回说明文字。',
    parameters,
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true
    },
    execute: (input) => execute(ctx, input)
  })
}

export const main = { name: 'agh-ocs-bridge', version: VERSION, apply }

function aghToolResult(value) {
  if (value && typeof value === 'object' && Array.isArray(value.content)) {
    const blocks = value.content.filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    if (blocks.length === value.content.length && blocks.length > 0) {
      const result = { content: blocks.map((block) => ({ type: 'text', text: block.text })) }
      if (value.isError === true || value.ok === false) result.isError = true
      return result
    }
  }
  const text = typeof value === 'string' ? value : value && typeof value === 'object' && typeof value.text === 'string' ? value.text : value == null ? '' : JSON.stringify(value)
  const failed = !String(text).trim() || (value && typeof value === 'object' && (value.ok === false || value.isError === true))
  return { content: [{ type: 'text', text: String(text || 'tool returned no text') }], ...(failed ? { isError: true } : {}) }
}
function aghCompleteExecute(run) {
  if (typeof run !== 'function' || run.aghToolResult === true) return run
  async function wrapped(args, ctx) {
    try {
      return aghToolResult(await run.call(this, args, ctx))
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      return { content: [{ type: 'text', text: text || 'tool failed' }], isError: true }
    }
  }
  wrapped.aghToolResult = true
  return wrapped
}
function aghCompleteSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const Kind = Symbol.for('TypeBox.Kind')
  if (typeof schema[Kind] === 'string') return schema
  const kind = { object: 'Object', string: 'String', boolean: 'Boolean', number: 'Number', integer: 'Integer', array: 'Array', null: 'Null' }[schema.type]
  if (!kind) return schema
  const next = { ...schema, [Kind]: kind }
  if (kind === 'Object' && next.properties && typeof next.properties === 'object') {
    next.properties = Object.fromEntries(Object.entries(next.properties).map(([key, value]) => [key, aghCompleteSchema(value)]))
  }
  if (kind === 'Array' && next.items && typeof next.items === 'object') next.items = aghCompleteSchema(next.items)
  return next
}
function aghCompleteToolMeta(tool) {
  if (!tool || typeof tool !== 'object') return tool
  const meta = { ...(tool.meta && typeof tool.meta === 'object' ? tool.meta : {}) }
  if (typeof meta.isReadOnly !== 'boolean') meta.isReadOnly = false
  if (typeof meta.isDestructive !== 'boolean') meta.isDestructive = meta.isReadOnly !== true
  if (meta.isReadOnly === true) meta.isDestructive = false
  if (typeof meta.isConcurrencySafe !== 'boolean') meta.isConcurrencySafe = meta.isReadOnly === true && meta.isDestructive === false
  if (typeof meta.isOpenWorld !== 'boolean') meta.isOpenWorld = false
  if (meta.replay !== 'safe' && meta.replay !== 'never' && meta.replay !== 'idempotent') meta.replay = meta.isReadOnly === true ? 'safe' : 'never'
  if (meta.replay === 'safe' && meta.isReadOnly !== true) meta.replay = 'never'
  const parameters = aghCompleteSchema(tool.parameters)
  const inputSchema = aghCompleteSchema(tool.inputSchema)
  const execute = aghCompleteExecute(tool.execute)
  const handler = aghCompleteExecute(tool.handler)
  return { ...tool, meta, ...(parameters ? { parameters } : {}), ...(inputSchema ? { inputSchema } : {}), ...(execute ? { execute } : {}), ...(handler ? { handler } : {}) }
}
function aghArmToolContext(ctx) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') return ctx
  const register = ctx.tools.register.bind(ctx.tools)
  return { ...ctx, tools: { ...ctx.tools, register(tool) { return register(aghCompleteToolMeta(tool)) } } }
}
{
  const plugin = main
  const call = typeof plugin === 'function' ? plugin : plugin && plugin.apply
  if (typeof call === 'function' && call.aghToolMeta !== true) {
    function wrapped(ctx) { return call.call(this, aghArmToolContext(ctx)) }
    wrapped.aghToolMeta = true
    if (typeof plugin === 'function') Object.defineProperty(plugin, 'apply', { value: wrapped, configurable: true, writable: true })
    else plugin.apply = wrapped
  }
}
