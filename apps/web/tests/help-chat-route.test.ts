import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionFunctionArgs } from 'react-router'
import { action } from '../app/routes/resources/chat'

const content = vi.hoisted(() => ({getSearchCatalog: vi.fn()}))
const quota = vi.hoisted(() => ({reserveHelpChatRequest: vi.fn()}))
vi.mock('../app/lib/content.server', () => content)
vi.mock('../app/lib/help-chat-quota.server', () => quota)

function request(body: string, headers: HeadersInit = {}, locale = 'en'): ActionFunctionArgs {
  const url = new URL(`https://help.test/${locale}/chat`)
  return {
    url, params: {locale}, context: {}, pattern: '/:locale/chat',
    request: new Request(url, {method: 'POST', headers: {origin: url.origin, 'content-type': 'application/json', ...headers}, body}),
  }
}

function providerResponse(content: unknown[]) {
  return new Response(JSON.stringify({content}), {status: 200})
}

function verdict(supported: boolean) {
  return {type: 'tool_use', id: 'verdict-1', name: 'submit_verdict', input: {supported}}
}

function answer(text: string, sources: string[] = ['s1']) {
  return {type: 'text', text: JSON.stringify({kind: sources.length ? 'answer' : 'clarify', quotes: sources.map((source) => ({source, text}))})}
}

beforeEach(() => {
  content.getSearchCatalog.mockReset()
  quota.reserveHelpChatRequest.mockReset().mockResolvedValue(true)
  content.getSearchCatalog.mockResolvedValue({articles: [
    {_id: 'guide', slug: 'inventory-guide', title: 'Inventory guide', summary: 'Set up your inventory.', language: 'en', productSlugs: ['inventory'], contentType: 'guide', body: [{_type: 'block', children: [{_type: 'span', text: 'Configure inventory settings in the dashboard.'}]}]},
    {_id: 'drafts.secret', slug: 'secret', title: 'Inventory secret', summary: 'Draft.', language: 'en', productSlugs: [], contentType: 'guide'},
    {_id: 'ja', slug: 'ja', title: 'Inventory', summary: 'Japanese.', language: 'ja', productSlugs: [], contentType: 'guide'},
  ]})
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
  vi.stubEnv('HELP_CHAT_ENABLED', 'true')
  vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'false')
  vi.stubEnv('HELP_CHAT_HUB', 'false')
  vi.stubEnv('HELP_CHAT_METRICS', 'false')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('help chat assistant endpoint', () => {
  it.each(['en', 'ja'] as const)('asks for a product only when matching guides are ambiguous, then uses the reply (%s)', async (locale) => {
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    const products = [
      {_id: 'cms', slug: 'cms', title: 'CMS', language: locale},
      {_id: 'inventory', slug: 'inventory', title: 'Inventory', language: locale},
    ]
    const articles = products.map(({slug}) => ({
      _id: `${slug}-guide`, slug: `${slug}-guide`, title: `${slug} setup`, summary: 'Setup',
      language: locale, productSlugs: [slug], contentType: 'guide',
      body: [{_type: 'block', children: [{_type: 'span', text: `Open the ${slug} setup dashboard.`}]}],
    }))
    content.getSearchCatalog.mockResolvedValue({products, articles})
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'setup'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-2', name: 'search_articles', input: {query: 'setup'}}]))
      .mockResolvedValueOnce(providerResponse([answer('Open the cms setup dashboard.')]))
    const first = locale === 'ja' ? 'setupの方法は？' : 'How do I set up?'
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: first}]}), {}, locale))
    const clarification = await response.json()
    expect(clarification.sources).toEqual([])
    expect(clarification.answer).toBe(locale === 'ja' ? 'どの製品についてお困りですか？製品名を教えてください。' : 'Which product are you using? Please tell me the product name.')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const reply = locale === 'ja' ? 'CMSを使っています' : 'CMS'
    const messages = [{role: 'user', content: first}, {role: 'assistant', content: clarification.answer}, {role: 'user', content: reply}]
    const followup = await action(request(JSON.stringify({messages}), {}, locale))
    expect((await followup.json()).sources).toEqual([{title: 'cms setup', slug: 'cms-guide', summary: 'Setup'}])
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).messages).toEqual(messages)
    const result = JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).messages.at(-1).content[0].content
    expect(result).toContain('cms setup')
    expect(result).not.toContain('inventory setup')
  })

  it('uses the last named product for follow-ups and discards old context on an explicit switch', async () => {
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    const products = [
      {_id: 'cms', slug: 'cms', title: 'CMS', language: 'en'},
      {_id: 'inventory', slug: 'inventory', title: 'Inventory', language: 'en'},
    ]
    content.getSearchCatalog.mockResolvedValue({products, articles: products.map(({slug}) => ({
      _id: slug, slug, title: `${slug} setup`, summary: 'Setup', language: 'en',
      productSlugs: [slug], contentType: 'guide', body: [],
    }))})
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'one', name: 'search_articles', input: {query: 'setup'}}]))
      .mockResolvedValueOnce(providerResponse([answer('', [])]))
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'two', name: 'search_articles', input: {query: 'setup'}}]))
      .mockResolvedValueOnce(providerResponse([answer('', [])]))
    const previous = [{role: 'user', content: 'Help with CMS setup'}, {role: 'assistant', content: 'CMS response'}]
    await action(request(JSON.stringify({messages: [...previous, {role: 'user', content: 'How do I set it up?'}]})))
    let result = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).messages.at(-1).content[0].content
    expect(result).toContain('cms setup')
    expect(result).not.toContain('inventory setup')
    await action(request(JSON.stringify({messages: [...previous, {role: 'user', content: 'Help with Inventory setup'}]})))
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).messages).toEqual([{role: 'user', content: 'Help with Inventory setup'}])
    result = JSON.parse(String(fetchMock.mock.calls[3][1]?.body)).messages.at(-1).content[0].content
    expect(result).toContain('inventory setup')
    expect(result).not.toContain('cms setup')
  })

  it('searches without a product when the user starts a new topic', async () => {
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    content.getSearchCatalog.mockResolvedValue({
      products: [{_id: 'cms', slug: 'cms', title: 'CMS', language: 'en'}, {_id: 'inventory', slug: 'inventory', title: 'Inventory', language: 'en'}],
      articles: [{_id: 'inventory', slug: 'inventory', title: 'Inventory import', summary: 'Import', language: 'en', productSlugs: ['inventory'], contentType: 'guide', body: []}],
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'one', name: 'search_articles', input: {query: 'import'}}]))
      .mockResolvedValueOnce(providerResponse([answer('', [])]))
    const messages = [{role: 'user', content: 'CMS setup'}, {role: 'assistant', content: 'CMS answer'}, {role: 'user', content: 'New question: how do I import?'}]
    const response = await action(request(JSON.stringify({messages})))
    expect(await response.json()).toMatchObject({sources: [{slug: 'inventory'}]})
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages).toEqual([messages[2]])
  })

  it('asks for a product after an unscoped search finds no guidance', async () => {
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    content.getSearchCatalog.mockResolvedValue({
      products: [{_id: 'cms', slug: 'cms', title: 'CMS', language: 'en'}],
      articles: [{_id: 'guide', slug: 'guide', title: 'CMS setup', summary: 'Setup', language: 'en', productSlugs: ['cms'], contentType: 'guide', body: []}],
    })
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'one', name: 'search_articles', input: {query: 'unmatched'}}]))
      .mockResolvedValueOnce(providerResponse([answer('', [])]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'How can I fix this?'}]})))
    expect(await response.json()).toMatchObject({answer: 'Which product are you using? Please tell me the product name.', sources: []})
  })

  it('keeps the unresolved question but drops older product context after clarification', async () => {
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    content.getSearchCatalog.mockResolvedValue({
      products: [{_id: 'cms', slug: 'cms', title: 'CMS', language: 'en'}, {_id: 'inventory', slug: 'inventory', title: 'Inventory', language: 'en'}],
      articles: [{_id: 'guide', slug: 'guide', title: 'Inventory setup', summary: 'Setup', language: 'en', productSlugs: ['inventory'], contentType: 'guide', body: []}],
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'one', name: 'search_articles', input: {query: 'setup'}}]))
      .mockResolvedValueOnce(providerResponse([answer('', [])]))
    const messages = [
      {role: 'user', content: 'CMS setup'}, {role: 'assistant', content: 'CMS answer'},
      {role: 'user', content: 'How do I set it up?'}, {role: 'assistant', content: 'Which product are you using? Please tell me the product name.'},
      {role: 'user', content: 'Inventory'},
    ]
    await action(request(JSON.stringify({messages})))
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages).toEqual(messages.slice(-3))
  })

  it('preserves related guides when the model cannot produce a verified answer', async () => {
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    content.getSearchCatalog.mockResolvedValue({
      products: [{_id: 'cms', slug: 'cms', title: 'CMS', language: 'en'}],
      articles: [{_id: 'cms-guide', slug: 'cms-guide', title: 'CMS installation', summary: 'Installation', language: 'en', productSlugs: ['cms'], contentType: 'guide', body: []}],
    })
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'one', name: 'search_articles', input: {query: 'cms installation'}}]))
      .mockResolvedValueOnce(providerResponse([answer('', [])]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'CMS installation'}]})))
    expect(await response.json()).toMatchObject({ok: true, sources: [{slug: 'cms-guide'}]})
  })

  it('asks which product when several are explicitly named', async () => {
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    content.getSearchCatalog.mockResolvedValue({
      products: [{_id: 'cms', slug: 'cms', title: 'CMS', language: 'en'}, {_id: 'inventory', slug: 'inventory', title: 'Inventory', language: 'en'}],
      articles: [{_id: 'a', language: 'en'}],
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'CMS or Inventory?'}]})))
    expect(await response.json()).toMatchObject({answer: 'Which product are you using? Please tell me the product name.', sources: []})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['en', 'ja'] as const)('scopes normal and fallback searches to the selected published product (%s)', async (locale) => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    content.getSearchCatalog.mockResolvedValue({
      products: [
        {_id: 'inventory', slug: 'inventory', language: locale},
        {_id: 'cms', slug: 'cms', language: locale},
      ],
      articles: [
        {_id: 'inventory-guide', slug: 'inventory-guide', title: 'Inventory setup', summary: 'Setup', language: locale, productSlugs: ['inventory'], contentType: 'guide', body: []},
        {_id: 'cms-guide', slug: 'cms-guide', title: 'CMS setup', summary: 'Setup', language: locale, productSlugs: ['cms'], contentType: 'guide', body: []},
      ],
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'setup unmatched'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'clarify', question: 'What do you need help with?'})}]))
    const response = await action(request(JSON.stringify({product: 'cms', messages: [{role: 'user', content: 'setup'}]}), {}, locale))
    expect(response.status).toBe(200)
    const toolResult = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).messages.at(-1).content[0].content
    expect(toolResult).toContain('CMS setup')
    expect(toolResult).not.toContain('Inventory setup')
    expect((await response.json()).sources).toEqual([{title: 'CMS setup', slug: 'cms-guide', summary: 'Setup'}])
  })

  it('rejects invalid, unknown, and unpublished product selections', async () => {
    content.getSearchCatalog.mockResolvedValue({products: [
      {_id: 'drafts.secret', slug: 'secret', language: 'en'},
      {_id: 'other-language', slug: 'other-language', language: 'ja'},
    ], articles: []})
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    for (const product of [null, '', 123, 'missing', 'secret', 'other-language', 'x'.repeat(101)]) {
      const response = await action(request(JSON.stringify({product, messages: [{role: 'user', content: 'hello'}]})))
      expect(response.status).toBe(400)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns cited conversational sections after evidence verification and handles a follow-up', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'setup inventory unmatched'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'answer', sections: [
        {text: 'Open your dashboard to configure inventory settings.', source: 's1', quote: 'Configure inventory settings in the dashboard.'},
      ]})}]))
      .mockResolvedValueOnce(providerResponse([verdict(true)]))
    const messages = [
      {role: 'user', content: 'How do I get started?'}, {role: 'assistant', content: 'Which product?'},
      {role: 'user', content: 'Inventory'}, {role: 'assistant', content: 'What would you like to do?'},
      {role: 'user', content: 'Configure it'}, {role: 'assistant', content: 'Which settings?'},
      {role: 'user', content: 'The basics'}, {role: 'assistant', content: 'Are you using the dashboard?'},
      {role: 'user', content: 'Yes, how?'},
    ]
    const response = await action(request(JSON.stringify({messages})))
    expect(await response.json()).toMatchObject({
      ok: true, conversational: true,
      sections: [{text: 'Open your dashboard to configure inventory settings.', sourceSlug: 'inventory-guide'}],
      sources: [{slug: 'inventory-guide'}],
    })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages).toEqual(messages)
    const searchResponse = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).messages.at(-1).content[0].content
    expect(searchResponse).toContain('Configure inventory settings in the dashboard.')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('shows original excerpts rather than a rejected paraphrase', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'answer', sections: [
        {text: 'Delete your inventory first.', source: 's1', quote: 'Configure inventory settings in the dashboard.'},
      ]})}]))
      .mockResolvedValueOnce(providerResponse([verdict(false)]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    const data = await response.json()
    expect(data.notice).toContain('could not verify')
    expect(data.sections[0].text).toBe('Configure inventory settings in the dashboard.')
    expect(JSON.stringify(data)).not.toContain('Delete your inventory')
  })

  it('rejects invented evidence before attempting verification', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'answer', sections: [
        {text: 'Delete your inventory.', source: 's1', quote: 'Delete your inventory.'},
      ]})}]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('returns a specific clarification and preserves related guides', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'clarify', question: 'Which inventory setting do you need help with?'})}]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(await response.json()).toMatchObject({answer: 'Which inventory setting do you need help with?', sources: [{slug: 'inventory-guide'}], conversational: true})
  })

  it('reports absent localized guides without calling the provider', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    content.getSearchCatalog.mockResolvedValue({articles: []})
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: '設定'}]}), {}, 'ja'))
    expect(await response.json()).toMatchObject({answer: 'この言語で公開されたガイドがまだありません。サポートにお問い合わせください。', sources: []})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['en', 'Hello!', 'Hello! What can I help you with in Moving Walls?'],
    ['ja', 'こんにちは', 'こんにちは。Moving Wallsの製品について、どのようなお手伝いが必要ですか？'],
  ])('handles a greeting in %s without provider or catalog calls', async (locale, greeting, expected) => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: greeting}]}), {}, locale))
    expect(await response.json()).toMatchObject({answer: expected, conversational: true, sources: []})
    expect(fetchMock).not.toHaveBeenCalled()
    expect(content.getSearchCatalog).not.toHaveBeenCalled()
    expect(quota.reserveHelpChatRequest).toHaveBeenCalledOnce()
  })

  it('rejects a clarification asking for a secret', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'clarify', question: 'What is your password?'})}]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
  })

  it('does not return a paraphrase when verification is unavailable', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'answer', sections: [
        {text: 'Open your dashboard.', source: 's1', quote: 'Configure inventory settings in the dashboard.'},
      ]})}]))
      .mockRejectedValueOnce(new Error('offline'))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ok: false, error: 'unavailable'})
  })

  it('rejects a verifier response that does not contain a valid verdict tool call', async () => {
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: JSON.stringify({kind: 'answer', sections: [
        {text: 'Open your dashboard.', source: 's1', quote: 'Configure inventory settings in the dashboard.'},
      ]})}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: '{"supported":true}'}]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ok: false, error: 'unavailable'})
  })

  it('accepts longer in-flight history after rollback but sends only the last two exchanges', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([answer('Configure inventory settings in the dashboard.')]))
    const messages = Array.from({length: 9}, (_, index) => ({role: index % 2 ? 'assistant' : 'user', content: `message ${index}`}))
    const response = await action(request(JSON.stringify({messages})))
    expect(response.status).toBe(200)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages).toEqual(messages.slice(-5))
  })

  it('uses the published article search tool and returns a grounded answer with source links', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([answer('Configure inventory settings in the dashboard.')]))

    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'How do I set up inventory?'}]})))
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(data).toEqual({
      ok: true,
      answer: 'Configure inventory settings in the dashboard.',
      sources: [{title: 'Inventory guide', slug: 'inventory-guide', summary: 'Set up your inventory.'}],
    })
    expect(content.getSearchCatalog).toHaveBeenCalledExactlyOnceWith('en')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.anthropic.com/v1/messages')
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('x-api-key')).toBe('test-key')
    const secondRequest = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(secondRequest.thinking).toEqual({type: 'disabled'})
    expect(secondRequest.messages[2].content[0].tool_use_id).toBe('tool-1')
    expect(secondRequest.messages[2].content[0].content).toContain('Configure inventory settings')
  })

  it('sends the relevant section of a long published article and returns only cited sources', async () => {
    content.getSearchCatalog.mockResolvedValue({articles: [
      {_id: 'long', slug: 'long', title: 'Inventory setup', summary: 'Setup.', language: 'en', productSlugs: [], contentType: 'guide', body: [{_type: 'block', children: [{_type: 'span', text: `${'unrelated '.repeat(400)}inventory settings are at the end.`}]}]},
      {_id: 'other', slug: 'other', title: 'Inventory basics', summary: 'Overview.', language: 'en', productSlugs: [], contentType: 'guide', body: [{_type: 'block', children: [{_type: 'span', text: 'Follow the inventory setup guide.'}]}]},
    ]})
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockImplementationOnce(async (_url, init) => {
        const requestBody = JSON.parse(String(init?.body))
        const results = JSON.parse(requestBody.messages[2].content[0].content)
        const selected = results[1]
        return providerResponse([answer(selected.excerpt.slice(-40).replace(/^…/, ''), [selected.id])])
      })
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    const data = await response.json()
    const sent = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    const results = JSON.parse(sent.messages[2].content[0].content)
    expect(results.find((item: {title: string}) => item.title === 'Inventory setup').excerpt).toContain('inventory settings are at the end')
    expect(data.sources).toHaveLength(1)
    expect(data.sources[0].title).toBe(results[1].title)
  })

  it('returns a clarification without sources when no guide matches', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'unmatched'}}]))
      .mockResolvedValueOnce(providerResponse([answer('Which product are you using?', [])]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'help'}]})))
    expect(await response.json()).toEqual({ok: true, answer: 'I could not find enough guidance. Could you share more details or contact support?', sources: []})
    const sent = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(sent.messages[2].content[0].content).toBe('[]')
  })

  it('lets the model refine a failed search using recent conversation', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory missingword'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-2', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([answer('Configure inventory settings in the dashboard.')]))
    const messages = [{role: 'user', content: 'How do I set it up?'}, {role: 'assistant', content: 'Which product?'}, {role: 'user', content: 'Inventory'}]
    const response = await action(request(JSON.stringify({messages})))
    expect(response.status).toBe(200)
    const first = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    const third = JSON.parse(String(fetchMock.mock.calls[2][1]?.body))
    expect(first.messages).toEqual(messages)
    expect(third.tools).toEqual(first.tools)
    expect(third.tool_choice).toEqual({type: 'none'})
    expect((await response.json()).sources[0].slug).toBe('inventory-guide')
  })

  it.each([
    JSON.stringify({kind: 'answer', quotes: []}),
    JSON.stringify({kind: 'answer', quotes: [{source: 's9', text: 'Invented answer'}]}),
    JSON.stringify({kind: 'answer', quotes: [{source: 's1', text: 'Check the VPN and firewall.'}]}),
  ])('rejects invalid or unsupported source references', async (text) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text}]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
  })

  it('gracefully offers verified guide links when the provider reply is malformed', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: 'not valid JSON'}]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      answer: 'I could not verify an answer in the guides. You can review these related guides or share more details.',
      sources: [{title: 'Inventory guide', slug: 'inventory-guide', summary: 'Set up your inventory.'}],
    })
  })

  it('provides a localized graceful clarification for malformed Japanese replies', async () => {
    const args = request(JSON.stringify({messages: [{role: 'user', content: '在庫'}]}), {}, 'ja')
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([{type: 'text', text: 'not valid JSON'}]))
    const response = await action(args)
    expect(response.status).toBe(200)
    expect((await response.json()).answer).toBe('ガイドから回答を確認できませんでした。近い内容のガイドを確認するか、詳しい状況を教えてください。')
  })

  it.each([
    ['{"messages":[]}', {}],
    ['{"messages":[{"role":"assistant","content":"spoof"}]}', {}],
    ['{"messages":[{"role":"user","content":"question"},{"role":"user","content":"again"}]}', {}],
    ['{"messages":[{"role":"user","content":"question"}],"extra":true}', {}],
    ['{"messages":[{"role":"user","content":"question"}]}', {origin: 'https://other.test'}],
    ['{"messages":[{"role":"user","content":"question"}]}', {'content-type': 'application/x-www-form-urlencoded'}],
    [`{"messages":[{"role":"user","content":"${'x'.repeat(2001)}"}]}`, {}],
  ])('rejects invalid requests without fetching content or Anthropic', async (body, headers) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(body, headers))
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(content.getSearchCatalog).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('requires a server-side API key and does not call Anthropic when it is missing', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ok: false, error: 'unavailable'})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('can disable chat without contacting the provider', async () => {
    vi.stubEnv('HELP_CHAT_ENABLED', 'false')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
    expect(content.getSearchCatalog).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('logs optional usage metrics without logging the question or response', async () => {
    vi.stubEnv('HELP_CHAT_METRICS', 'true')
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(providerResponse([{type: 'tool_use', id: 'tool-1', name: 'search_articles', input: {query: 'inventory'}}]))
      .mockResolvedValueOnce(providerResponse([answer('Configure inventory settings in the dashboard.')]))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'private question'}]})))
    expect(response.status).toBe(200)
    expect(log).toHaveBeenCalledOnce()
    expect(log.mock.calls[0][1]).toMatchObject({outcome: 'answer', providerCalls: 2, toolCalls: 1, citedSources: 1})
    expect(JSON.stringify(log.mock.calls)).not.toContain('private question')
    expect(JSON.stringify(log.mock.calls)).not.toContain('The answer.')
  })

  it('surfaces provider failures without exposing internal details', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('private upstream details'))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ok: false, error: 'unavailable'})
    expect(log).toHaveBeenCalledWith('Help chat request failed:', 'provider_error')
  })

  it('rejects exhausted quota before retrieving content or contacting Anthropic', async () => {
    quota.reserveHelpChatRequest.mockResolvedValue(false)
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ok: false, error: 'rate_limited'})
    expect(content.getSearchCatalog).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails closed if the quota database is unavailable', async () => {
    quota.reserveHelpChatRequest.mockRejectedValue(new Error('private database details'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('Help chat request failed:', 'quota_error')
    expect(JSON.stringify(log.mock.calls)).not.toContain('private database details')
  })

  it.each([
    [{content: [], stop_reason: 'end_turn'}, 200],
    [{content: [{type: 'thinking'}], stop_reason: 'end_turn'}, 200],
    [{content: [{type: 'text', text: '{"kind":"answer"'}], stop_reason: 'max_tokens'}, 503],
  ])('handles incomplete provider output without inventing answer text', async (body, expectedStatus) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), {status: 200}))
    const response = await action(request(JSON.stringify({messages: [{role: 'user', content: 'inventory'}]})))
    expect(response.status).toBe(expectedStatus)
    if (expectedStatus === 200) {
      expect((await response.json()).answer).toBe('I could not verify an answer in the guides. You can review these related guides or share more details.')
    }
  })
})
