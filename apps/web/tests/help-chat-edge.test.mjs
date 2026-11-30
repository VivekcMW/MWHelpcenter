import { describe, expect, it, vi } from 'vitest'
import handler from '../../../netlify/edge-functions/help-chat-rate-limit.js'

describe('HelpChat edge middleware', () => {
  it('passes the original response through without modifying it', async () => {
    const response = new Response('answer', {status: 200, headers: {'cache-control': 'no-store'}})
    const next = vi.fn().mockResolvedValue(response)
    expect(await handler(new Request('https://help.test/en/chat', {method: 'POST'}), {next})).toBe(response)
    expect(next).toHaveBeenCalledOnce()
  })
})
