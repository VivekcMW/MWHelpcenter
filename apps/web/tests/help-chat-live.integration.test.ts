import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActionFunctionArgs } from 'react-router'
import { action } from '../app/routes/resources/chat'

vi.mock('../app/lib/help-chat-quota.server', () => ({reserveHelpChatRequest: vi.fn().mockResolvedValue(true)}))

const enabled = process.env.HELP_CHAT_LIVE_TEST === 'true'

describe.skipIf(!enabled)('live conversational HelpChat evaluation', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('finds an inventory guide and handles a follow-up in the default answer mode', async () => {
    vi.stubEnv('CONTENT_MODE', 'demo')
    vi.stubEnv('HELP_CHAT_ENABLED', 'true')
    vi.stubEnv('HELP_CHAT_HUB', 'true')
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'false')
    const url = new URL('https://help.test/en/chat')
    async function ask(messages: {role: 'user' | 'assistant'; content: string}[]) {
      const request = new Request(url, {method: 'POST', headers: {origin: url.origin, 'content-type': 'application/json'}, body: JSON.stringify({messages})})
      const response = await action({url, params: {locale: 'en'}, context: {}, pattern: '/:locale/chat', request})
      expect(response.status).toBe(200)
      return response.json()
    }
    const question = 'Where can I get the inventory import template?'
    const first = await ask([{role: 'user', content: question}])
    expect(first.sources.map((source: {slug: string}) => source.slug)).toContain('import-inventories')
    const followup = await ask([{role: 'user', content: question}, {role: 'assistant', content: first.answer}, {role: 'user', content: 'What should I check before importing?'}])
    expect(followup.sources.map((source: {slug: string}) => source.slug)).toContain('import-inventories')
  }, 50_000)

  it.each([
    ['en', 'How should I check inventory identifiers before importing?', 'import-inventories'],
    ['en', 'Where can I get the inventory import template?', 'import-inventories'],
    ['en', 'What should I document when planning a campaign?', 'planning-checklist'],
    ['en', 'What should I compare when reviewing campaign delivery totals?', 'campaign-delivery-checks'],
    ['en', 'How can I prepare a small inventory test batch?', 'import-inventories'],
    ['en', 'Who should I ask about my workspace access?', 'getting-started'],
    ['en', 'What should I tell support if campaign delivery totals differ?', 'campaign-delivery-checks'],
    ['ja', '広告枠のインポート前に識別子をどう確認しますか？', 'import-inventories'],
    ['ja', 'キャンペーン計画ではどの情報を文書にまとめますか？', 'planning-checklist'],
    ['ja', '配信実績を比較する時の確認事項は？', 'campaign-delivery-checks'],
  ])('answers a demo question in %s: %s', async (locale, question, expectedSlug) => {
    vi.stubEnv('CONTENT_MODE', 'demo')
    vi.stubEnv('HELP_CHAT_ENABLED', 'true')
    vi.stubEnv('HELP_CHAT_CONVERSATIONAL', 'true')
    const url = new URL(`https://help.test/${locale}/chat`)
    const args: ActionFunctionArgs = {
      url, params: {locale}, context: {}, pattern: '/:locale/chat',
      request: new Request(url, {
        method: 'POST',
        headers: {origin: url.origin, 'content-type': 'application/json'},
        body: JSON.stringify({messages: [{role: 'user', content: question}]}),
      }),
    }
    const response = await action(args)
    const data = await response.json()
    expect(response.status).toBe(200)
    expect(data.ok).toBe(true)
    expect(data.conversational).toBe(true)
    expect(data.answer).toBeTruthy()
    expect(data.sections?.length, JSON.stringify({answer: data.answer, sources: data.sources})).toBeGreaterThan(0)
    expect(data.sources.map((source: {slug: string}) => source.slug)).toContain(expectedSlug)
    for (const section of data.sections) expect(data.sources.some((source: {slug: string}) => source.slug === section.sourceSlug)).toBe(true)
  }, 50_000)
})
