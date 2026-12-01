export function buildOpenAICompatVisionUrl(path: string) {
  return `https://llm.runninghub.ai/v1/${path.replace(/^\/+/, '')}`;
}

export function getOpenAICompatVisionApiKey() {
  return process.env.RUNNINGHUB_API_KEY || '';
}

export function getOpenAICompatVisionModel() {
  return process.env.RUNNINGHUB_VISION_MODEL || 'openai/gpt-5.4-mini';
}
