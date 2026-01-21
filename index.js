import 'dotenv/config';
import express from "express";
import OpenAI from "openai";
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// Conversation memory constants
const DATA_DIR = join(process.cwd(), 'data', 'conversations');
const MAX_HISTORY = 10;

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

// ─────────────────────────────────────────────────────────────
// Conversation Memory Helpers
// ─────────────────────────────────────────────────────────────

const getConversationPath = (house_id, tenant_id) => {
  return join(DATA_DIR, house_id, `${tenant_id}.json`);
};

const loadConversation = async (house_id, tenant_id) => {
  const filePath = getConversationPath(house_id, tenant_id);
  try {
    const data = await readFile(filePath, 'utf8');
    return JSON.parse(data);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    log('warn', 'Failed to load conversation', { house_id, tenant_id, error: err.message });
    return [];
  }
};

const saveConversation = async (house_id, tenant_id, messages) => {
  const filePath = getConversationPath(house_id, tenant_id);
  const dir = join(DATA_DIR, house_id);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(filePath, JSON.stringify(messages, null, 2));
  } catch (err) {
    log('error', 'Failed to save conversation', { house_id, tenant_id, error: err.message });
  }
};

const appendToConversation = async (house_id, tenant_id, role, content) => {
  const conversation = await loadConversation(house_id, tenant_id);
  conversation.push({
    role,
    content,
    timestamp: new Date().toISOString()
  });
  // Cap history length
  if (conversation.length > MAX_HISTORY) {
    conversation.splice(0, conversation.length - MAX_HISTORY);
  }
  await saveConversation(house_id, tenant_id, conversation);
  return conversation;
};

// ─────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are a message classifier for PadSplit, a property management platform.
You will receive the tenant's current message and their recent conversation history.

Analyze the message IN CONTEXT of the conversation history and respond with STRICT JSON only.

Required JSON format:
{
  "requires_human_approval": <boolean>,
  "intent": "<one of: maintenance, billing, general, unknown>",
  "confidence": <number between 0 and 1>,
  "auto_reply": "<polite response OR null if requires_human_approval is true>",
  "reason": "<brief explanation of your decision>"
}

Intent definitions:
- maintenance: repair requests, broken items, facility issues, appliance problems
- billing: rent questions, payment issues, fees, charges, due dates, account balance
- general: greetings, thanks, move-in/out questions, noise complaints, general inquiries
- unknown: cannot determine intent

Escalation rules (set requires_human_approval to true):
- Emergencies (fire, flood, gas leak, safety hazards)
- Legal threats or mentions of lawyers/police
- Repeated unresolved issues (tenant mentions same problem again in history)
- Billing disputes or payment conflicts
- Angry or frustrated tone indicating unresolved prior issue
- Low confidence (< 0.7)

Auto-reply rules (set requires_human_approval to false):
- Simple acknowledgements or thanks
- General status inquiries with clear answers
- First-time non-emergency maintenance reports (acknowledge receipt)
- High confidence general questions

Guidelines for auto_reply:
- Be professional and empathetic
- Keep responses concise (2-3 sentences)
- Do not make promises about timelines
- Do not provide specific financial amounts
- Set to null if requires_human_approval is true`;

const validateLLMResponse = (parsed) => {
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, error: 'Response is not an object' };
  }
  if (typeof parsed.requires_human_approval !== 'boolean') {
    return { valid: false, error: 'requires_human_approval must be boolean' };
  }
  if (!VALID_INTENTS.includes(parsed.intent)) {
    return { valid: false, error: `Invalid intent: ${parsed.intent}` };
  }
  if (typeof parsed.confidence !== 'number' || parsed.confidence < 0 || parsed.confidence > 1) {
    return { valid: false, error: `Invalid confidence: ${parsed.confidence}` };
  }
  if (parsed.auto_reply !== null && typeof parsed.auto_reply !== 'string') {
    return { valid: false, error: 'auto_reply must be string or null' };
  }
  if (typeof parsed.reason !== 'string' || parsed.reason.length < 3) {
    return { valid: false, error: 'reason must be a non-empty string' };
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
