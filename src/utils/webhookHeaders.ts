export const webhookHeaders = (): Record<string, string> => {
  const key = process.env.AGENT_WEBHOOK_KEY?.trim()
  return { 'Content-Type': 'application/json', ...(key && { 'x-agent-webhook-key': key }) }
}
