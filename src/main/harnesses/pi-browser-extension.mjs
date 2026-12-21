// Loaded by the external pi process. Keep this extension free of Baton and pi package imports.
export default async function batonBrowser(pi) {
  const { BATON_BROWSER_URL: url, BATON_BROWSER_TOKEN: token } = process.env
  if (!url || !token) return

  let id = 0
  let protocolVersion = '2025-03-26'
  async function request(method, params, { notification = false, signal } = {}) {
    const timeout = AbortSignal.timeout(method === 'tools/call' ? 65_000 : 5_000)
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': protocolVersion
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(notification ? {} : { id: ++id }) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    if (!response.ok) throw new Error(`Baton browser ${method} failed (HTTP ${response.status})`)
    if (notification) return
    // Baton's stateless Streamable HTTP endpoint returns JSON for every request.
    const { result, error } = await response.json()
    if (error) throw new Error(error.message)
    return result
  }

  const initialized = await request('initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'baton-pi', version: '1.0.0' }
  })
  protocolVersion = initialized.protocolVersion
  await request('notifications/initialized', undefined, { notification: true })
  const { tools } = await request('tools/list')

  for (const { name, description, inputSchema } of tools) {
    pi.registerTool({
      name,
      label: name,
      description,
      parameters: inputSchema,
      async execute(_toolCallId, args, signal) {
        const result = await request('tools/call', { name, arguments: args }, { signal })
        if (result.isError) {
          throw new Error(result.content.filter(item => item.type === 'text').map(item => item.text).join('\n') || 'Baton browser tool failed')
        }
        return { content: result.content, details: {} }
      }
    })
  }
}
