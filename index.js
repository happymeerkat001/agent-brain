import 'dotenv/config';
import express from "express";
import OpenAI from "openai";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

function validateRequest(body) {
  const required = [
    'source',
    'house_id',
    'tenant_id',
    'message_text'
  ];
  // correlation_id is optional - auto-generated if missing

  for (const key of required) {
    if (!body[key] || typeof body[key] !== 'string') {
      return `Invalid or missing field: ${key}`;
    }
  }

  if (body.message_text.length > 2000) {
    return 'message_text too long';
  }

  return null;
}

if (!OPENAI_API_KEY) {
  console.error(JSON.stringify({
    level: "fatal",
    message: "OPENAI_API_KEY is required"
  }));
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '10kb' }));

const PORT = process.env.PORT || 3101;

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: Date.now()
  });
});

const VALID_INTENTS = ['maintenance', 'billing', 'general', 'unknown'];
const APPROVAL_REQUIRED_INTENTS = ['maintenance', 'billing'];

const HIGH_RISK_KEYWORDS = [
  'lawyer', 'sue', 'legal', 'threat', 'police',
  'urgent', 'emergency', 'fire', 'flood', 'gas leak', 'dangerous'
];

const containsHighRiskLanguage = (text) => {
  const lower = text.toLowerCase();
  return HIGH_RISK_KEYWORDS.some(keyword => lower.includes(keyword));
};

const log = (level, message, data = {}) => {
  console.log(JSON.stringify({ level, message, timestamp: new Date().toISOString(), ...data }));
};

const SYSTEM_PROMPT = `You are a message classifier for PadSplit, a property management platform.

Analyze the tenant message and respond with STRICT JSON only. No markdown, no explanation.

Required JSON format:
{
  "intent": "<one of: maintenance, billing, general, unknown>",
  "confidence": <number between 0 and 1>,
  "draftReply": "<polite, calm response suitable for PadSplit tenants>"
}

Intent definitions:
- maintenance: repair requests, broken items, facility issues, appliance problems
- billing: rent questions, payment issues, fees, charges, due dates, account balance
- general: greetings, thanks, move-in/out questions, noise complaints, general inquiries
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

app.post('/evaluate-message', async (req, res) => {
  const error = validateRequest(req.body);
  if (error) {
    return res.status(400).json({
      error,
      correlation_id: req.body?.correlation_id ?? 'unknown'
    });
  }

  const { source, house_id, tenant_id, message_text } = req.body;
  const correlation_id = req.body.correlation_id || `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  log('info', 'Received evaluation request', { correlation_id, source, house_id, tenant_id });

  try {
    const llmResult = await evaluateMessage(message_text, correlation_id);
    const isHighRisk = containsHighRiskLanguage(message_text);

    // Determine riskLevel (must be computed before needsApproval)
    let riskLevel;
    if (isHighRisk) {
      riskLevel = 'high';
    } else if (llmResult.intent === 'maintenance') {
      riskLevel = 'high';
    } else if (llmResult.intent === 'billing') {
      riskLevel = 'medium';
    } else if (llmResult.confidence < 0.7) {
      riskLevel = 'medium';
    } else {
      riskLevel = 'low';
    }

    // Determine needsApproval
    const needsApproval = riskLevel === 'high';

    // Response: exactly 6 fields per contract
    const response = {
      intent: llmResult.intent,
      confidence: llmResult.confidence,
      needsApproval,
      riskLevel,
      draftReply: llmResult.draftReply,
      correlation_id
    };

    log('info', 'Evaluation complete', {
      correlation_id,
      intent: response.intent,
      needsApproval,
      riskLevel,
      isHighRisk
    });

    return res.json(response);
  } catch (err) {
    log('error', 'Evaluation failed', { correlation_id, error: err.message });
    return res.status(500).json({ error: err.message, correlation_id });
  }
});

const evaluateMessage = async (messageText, correlation_id) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `Tenant message: ${messageText}` }
      ],
      temperature: 0.3,
      max_tokens: 500
    }, { signal: controller.signal });

    const raw = completion.choices[0]?.message?.content || '';
    log('debug', 'LLM raw response', { correlation_id, raw });

    const cleaned = raw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      throw new Error('LLM returned invalid JSON');
    }
    const validation = validateLLMResponse(parsed);

    if (!validation.valid) {
      throw new Error(`LLM response validation failed: ${validation.error}`);
    }

    return parsed;
  } finally {
    clearTimeout(timeout);
  }
};

process.on('SIGTERM', () => {
  log('info', 'Shutting down');
  process.exit(0);
});

process.on('unhandledRejection', (reason) => {
  log('error', 'Unhandled Rejection', {
    reason: String(reason),
  });
});

process.on('uncaughtException', (err) => {
  log('fatal', 'Uncaught Exception', {
    error: err.message,
    stack: err.stack,
  });
  process.exit(1);
});

app.listen(PORT, () => {
  log('info', `agent-brain listening on port ${PORT}`);
});
