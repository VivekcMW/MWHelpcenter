export default (_request, context) => context.next()

export const config = {
  path: ['/en/chat', '/ja/chat'],
  rateLimit: {
    windowLimit: 20,
    windowSize: 60,
    aggregateBy: ['ip', 'domain'],
  },
}
