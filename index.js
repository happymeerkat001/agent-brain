import express from "express";
import OpenAI from "openai";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

if (!OPENAI_API_KEY) {
  console.error(JSON.stringify({
    level: "fatal",
    message: "OPENAI_API_KEY is required"
  }));
  process.exit(1);
}

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3100;

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: Date.now()
  });
});

if (!OPENAI_API_KEY) {
  console.error(JSON.stringify({ level: 'fatal', message: 'OPENAI_API_KEY is required' }));
  process.exit(1);
}


const VALID_INTENTS = ['maintenance', 'payment', 'noise', 'general', 'unknown'];
const APPROVAL_REQUIRED_INTENTS = ['maintenance', 'payment'];

const log = (level, message, data = {}) => {
  console.log(JSON.stringify({ level, message, timestamp: new Date().toISOString(), ...data }));
};

const SYSTEM_PROMPT = `You are a message classifier for PadSplit, a property management platform.

Analyze the tenant message and respond with STRICT JSON only. No markdown, no explanation.

Required JSON format:
{
  "intent": "<one of: maintenance, payment, noise, general, unknown>",
  "confidence": <number between 0 and 1>,
  "draftReply": "<polite, calm response suitable for PadSplit tenants>"
}

Intent definitions:
- maintenance: repair requests, broken items, facility issues, appliance problems
- payment: rent questions, billing, fees, payment methods, due dates
- noise: noise complaints, neighbor disputes, quiet hours
- general: greetings, thanks, move-in/out questions, general inquiries
- unknown: cannot determine intent

Guidelines for draftReply:
- Be professional and empathetic
- Keep responses concise (2-3 sentences)
- Do not make promises about timelines
- Do not provide specific financial amounts`;

const validateLLMResponse = (parsed) => {
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, error: 'Response is not an object' };
  }
  if (!VALID_INTENTS.includes(parsed.intent)) {
    return { valid: false, error: `Invalid intent: ${parsed.intent}` };
  }
  if (typeof parsed.confidence !== 'number' || parsed.confidence < 0 || parsed.confidence > 1) {
    return { valid: false, error: `Invalid confidence: ${parsed.confidence}` };
  }
  if (typeof parsed.draftReply !== 'string' || parsed.draftReply.length < 10) {
    return { valid: false, error: 'Invalid or too short draftReply' };
  }
  return { valid: true };
};

const evaluateMessage = async (messageText, correlationId) => {
  const completion = await openai.chat.completions.create({
    model: 'gpt-4.1-mini',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `Tenant message: ${messageText}` }
    ],
    temperature: 0.3,
    max_tokens: 500
  });

  const raw = completion.choices[0]?.message?.content || '';
  log('debug', 'LLM raw response', { correlationId, raw });

  // Strip markdown code blocks if present
  const cleaned = raw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`Failed to parse LLM response as JSON: ${e.message}`);
  }

  const validation = validateLLMResponse(parsed);
  if (!validation.valid) {
    throw new Error(`LLM response validation failed: ${validation.error}`);
  }

  return parsed;
};

app.post('/evaluate-message', async (req, res) => {
  const { correlationId, source, houseId, tenantId, messageText } = req.body;

  if (!correlationId || !messageText) {
    return res.status(400).json({ error: 'correlationId and messageText are required' });
  }

  log('info', 'Received evaluation request', { correlationId, source, houseId, tenantId });

  try {
    const llmResult = await evaluateMessage(messageText, correlationId);

    // Apply business rules in code
    const needsApproval = APPROVAL_REQUIRED_INTENTS.includes(llmResult.intent);
    const riskLevel = needsApproval ? 'high' : 'low';

    const response = {
      needsApproval,
      intent: llmResult.intent,
      confidence: llmResult.confidence,
      draftReply: llmResult.draftReply,
      riskLevel,
      correlationId
    };

    log('info', 'Evaluation complete', { correlationId, intent: response.intent, needsApproval, riskLevel });

    return res.json(response);
  } catch (err) {
    log('error', 'Evaluation failed', { correlationId, error: err.message });
    return res.status(500).json({ error: err.message, correlationId });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.listen(PORT, () => {
  log('info', `agent-brain listening on port ${PORT}`);
});
