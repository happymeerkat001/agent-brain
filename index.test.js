import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';

// ============================================================
// Unit Tests: Pure Business Logic (extracted for testing)
// ============================================================

const VALID_INTENTS = ['maintenance', 'billing', 'general', 'unknown'];
const APPROVAL_REQUIRED_INTENTS = ['maintenance', 'billing'];
const HIGH_RISK_KEYWORDS = [
  'lawyer', 'sue', 'legal', 'threat', 'police',
  'urgent', 'emergency', 'fire', 'flood', 'gas leak', 'dangerous'
];

function validateRequest(body) {
  const required = ['source', 'house_id', 'tenant_id', 'message_text'];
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

function containsHighRiskLanguage(text) {
  const lower = text.toLowerCase();
  return HIGH_RISK_KEYWORDS.some(keyword => lower.includes(keyword));
}

function validateLLMResponse(parsed) {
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
}

function computeRiskLevel(intent, confidence, isHighRisk) {
  if (isHighRisk || intent === 'maintenance') {
    return 'high';
  } else if (intent === 'billing' || confidence < 0.7) {
    return 'medium';
  }
  return 'low';
}

function computeNeedsApproval(intent, isHighRisk) {
  return isHighRisk || APPROVAL_REQUIRED_INTENTS.includes(intent);
}

// ============================================================
// Canonical Fixtures (reusable test data)
// ============================================================

export const FIXTURES = {
  autoReply: {
    request: {
      correlation_id: 'fix-auto-001',
      source: 'sms',
      house_id: 'house-1',
      tenant_id: 'tenant-1',
      message_text: 'Thanks for your help!'
    },
    expectedResponse: {
      needsApproval: false,
      intent: 'general',
      confidence: 0.92,
      riskLevel: 'low'
    }
  },
  approvalRequired: {
    request: {
      correlation_id: 'fix-maint-002',
      source: 'sms',
      house_id: 'house-2',
      tenant_id: 'tenant-2',
      message_text: 'The kitchen sink is leaking badly'
    },
    expectedResponse: {
      needsApproval: true,
      intent: 'maintenance',
      confidence: 0.88,
      riskLevel: 'high'
    }
  },
  edgeUnknown: {
    request: {
      correlation_id: 'fix-edge-003',
      source: 'sms',
      house_id: 'house-3',
      tenant_id: 'tenant-3',
      message_text: 'asdfghjkl'
    },
    expectedResponse: {
      needsApproval: false,
      intent: 'unknown',
      confidence: 0.45,
      riskLevel: 'medium'
    }
  }
};

// ============================================================
// Test: Request Validation
// ============================================================

describe('validateRequest', () => {
  it('accepts valid snake_case request', () => {
    const body = {
      correlation_id: 'test-123',
      source: 'sms',
      house_id: 'h1',
      tenant_id: 't1',
      message_text: 'Hello there'
    };
    assert.strictEqual(validateRequest(body), null);
  });

  it('rejects camelCase fields (old format)', () => {
    const body = {
      correlationId: 'test-123',
      source: 'sms',
      houseId: 'h1',
      tenantId: 't1',
      messageText: 'Hello there'
    };
    assert.strictEqual(validateRequest(body), 'Invalid or missing field: house_id');
  });

  it('accepts request without correlation_id (now optional)', () => {
    const body = { source: 'sms', house_id: 'h1', tenant_id: 't1', message_text: 'Hi' };
    assert.strictEqual(validateRequest(body), null);
  });

  it('rejects missing message_text', () => {
    const body = { correlation_id: 'x', source: 'sms', house_id: 'h1', tenant_id: 't1' };
    assert.strictEqual(validateRequest(body), 'Invalid or missing field: message_text');
  });

  it('rejects message_text > 2000 chars', () => {
    const body = {
      correlation_id: 'x',
      source: 'sms',
      house_id: 'h1',
      tenant_id: 't1',
      message_text: 'a'.repeat(2001)
    };
    assert.strictEqual(validateRequest(body), 'message_text too long');
  });

  it('rejects empty string fields', () => {
    const body = {
      source: '',
      house_id: 'h1',
      tenant_id: 't1',
      message_text: 'Hi'
    };
    assert.strictEqual(validateRequest(body), 'Invalid or missing field: source');
  });
});

// ============================================================
// Test: High-Risk Language Detection
// ============================================================

describe('containsHighRiskLanguage', () => {
  it('detects "lawyer"', () => {
    assert.strictEqual(containsHighRiskLanguage('I will contact my lawyer'), true);
  });

  it('detects "sue" (case insensitive)', () => {
    assert.strictEqual(containsHighRiskLanguage('I will SUE you'), true);
  });

  it('detects "legal"', () => {
    assert.strictEqual(containsHighRiskLanguage('Taking legal action'), true);
  });

  it('detects "threat"', () => {
    assert.strictEqual(containsHighRiskLanguage('This is a threat'), true);
  });

  it('detects "police"', () => {
    assert.strictEqual(containsHighRiskLanguage('Calling the police now'), true);
  });

  it('detects "urgent"', () => {
    assert.strictEqual(containsHighRiskLanguage('This is urgent!'), true);
  });

  it('detects "emergency"', () => {
    assert.strictEqual(containsHighRiskLanguage('Emergency situation'), true);
  });

  it('detects "fire"', () => {
    assert.strictEqual(containsHighRiskLanguage('There is a fire!'), true);
  });

  it('detects "flood"', () => {
    assert.strictEqual(containsHighRiskLanguage('My room is flooding'), true);
  });

  it('detects "gas leak"', () => {
    assert.strictEqual(containsHighRiskLanguage('I smell a gas leak'), true);
  });

  it('detects "dangerous"', () => {
    assert.strictEqual(containsHighRiskLanguage('This is dangerous'), true);
  });

  it('returns false for normal message', () => {
    assert.strictEqual(containsHighRiskLanguage('Hello, how are you?'), false);
  });

  it('returns false for maintenance without keywords', () => {
    assert.strictEqual(containsHighRiskLanguage('The sink is broken'), false);
  });
});

// ============================================================
// Test: LLM Response Validation
// ============================================================

describe('validateLLMResponse', () => {
  it('accepts valid response with maintenance intent', () => {
    const res = { intent: 'maintenance', confidence: 0.9, draftReply: 'We will look into this.' };
    assert.deepStrictEqual(validateLLMResponse(res), { valid: true });
  });

  it('accepts valid response with billing intent', () => {
    const res = { intent: 'billing', confidence: 0.85, draftReply: 'Let me check your account.' };
    assert.deepStrictEqual(validateLLMResponse(res), { valid: true });
  });

  it('accepts valid response with general intent', () => {
    const res = { intent: 'general', confidence: 0.95, draftReply: 'Thank you for reaching out!' };
    assert.deepStrictEqual(validateLLMResponse(res), { valid: true });
  });

  it('accepts valid response with unknown intent', () => {
    const res = { intent: 'unknown', confidence: 0.3, draftReply: 'Could you clarify your request?' };
    assert.deepStrictEqual(validateLLMResponse(res), { valid: true });
  });

  it('rejects "payment" intent (removed)', () => {
    const res = { intent: 'payment', confidence: 0.9, draftReply: 'Checking your payment.' };
    assert.strictEqual(validateLLMResponse(res).valid, false);
    assert.match(validateLLMResponse(res).error, /Invalid intent: payment/);
  });

  it('rejects "noise" intent (removed)', () => {
    const res = { intent: 'noise', confidence: 0.9, draftReply: 'Sorry about the noise.' };
    assert.strictEqual(validateLLMResponse(res).valid, false);
    assert.match(validateLLMResponse(res).error, /Invalid intent: noise/);
  });

  it('rejects null response', () => {
    assert.strictEqual(validateLLMResponse(null).valid, false);
  });

  it('rejects confidence > 1', () => {
    const res = { intent: 'general', confidence: 1.5, draftReply: 'Hello there friend!' };
    assert.strictEqual(validateLLMResponse(res).valid, false);
  });

  it('rejects confidence < 0', () => {
    const res = { intent: 'general', confidence: -0.1, draftReply: 'Hello there friend!' };
    assert.strictEqual(validateLLMResponse(res).valid, false);
  });

  it('rejects short draftReply', () => {
    const res = { intent: 'general', confidence: 0.9, draftReply: 'Hi' };
    assert.strictEqual(validateLLMResponse(res).valid, false);
  });
});

// ============================================================
// Test: Risk Level Computation
// ============================================================

describe('computeRiskLevel', () => {
  it('maintenance → high', () => {
    assert.strictEqual(computeRiskLevel('maintenance', 0.9, false), 'high');
  });

  it('maintenance with low confidence → high', () => {
    assert.strictEqual(computeRiskLevel('maintenance', 0.5, false), 'high');
  });

  it('high-risk keywords → high (even if general)', () => {
    assert.strictEqual(computeRiskLevel('general', 0.9, true), 'high');
  });

  it('billing → medium', () => {
    assert.strictEqual(computeRiskLevel('billing', 0.9, false), 'medium');
  });

  it('general with confidence < 0.7 → medium', () => {
    assert.strictEqual(computeRiskLevel('general', 0.6, false), 'medium');
  });

  it('unknown with confidence < 0.7 → medium', () => {
    assert.strictEqual(computeRiskLevel('unknown', 0.5, false), 'medium');
  });

  it('general with confidence >= 0.7 → low', () => {
    assert.strictEqual(computeRiskLevel('general', 0.7, false), 'low');
  });

  it('general with confidence 0.9 → low', () => {
    assert.strictEqual(computeRiskLevel('general', 0.9, false), 'low');
  });

  it('unknown with confidence >= 0.7 → low', () => {
    assert.strictEqual(computeRiskLevel('unknown', 0.8, false), 'low');
  });
});

// ============================================================
// Test: needsApproval Computation
// ============================================================

describe('computeNeedsApproval', () => {
  it('maintenance → true', () => {
    assert.strictEqual(computeNeedsApproval('maintenance', false), true);
  });

  it('billing → true', () => {
    assert.strictEqual(computeNeedsApproval('billing', false), true);
  });

  it('general → false', () => {
    assert.strictEqual(computeNeedsApproval('general', false), false);
  });

  it('unknown → false', () => {
    assert.strictEqual(computeNeedsApproval('unknown', false), false);
  });

  it('general + high-risk → true (override)', () => {
    assert.strictEqual(computeNeedsApproval('general', true), true);
  });

  it('unknown + high-risk → true (override)', () => {
    assert.strictEqual(computeNeedsApproval('unknown', true), true);
  });
});

// ============================================================
// Test: Full Scenario Matrix
// ============================================================

describe('Full scenario matrix', () => {
  const scenarios = [
    // [message, intent, confidence, expectedNeedsApproval, expectedRiskLevel, description]
    ['The sink is broken', 'maintenance', 0.9, true, 'high', 'Maintenance request'],
    ['When is rent due?', 'billing', 0.85, true, 'medium', 'Billing question'],
    ['Hello!', 'general', 0.95, false, 'low', 'General greeting'],
    ['asdfgh', 'unknown', 0.3, false, 'medium', 'Unknown low confidence'],
    ['I will sue you!', 'general', 0.9, true, 'high', 'High-risk threat'],
    ['There is a fire emergency!', 'maintenance', 0.9, true, 'high', 'Emergency maintenance'],
    ['I will call my lawyer', 'billing', 0.8, true, 'high', 'Legal threat on billing'],
    ['Thanks for your help', 'general', 0.65, false, 'medium', 'General low confidence'],
  ];

  for (const [message, intent, confidence, expectedApproval, expectedRisk, desc] of scenarios) {
    it(desc, () => {
      const isHighRisk = containsHighRiskLanguage(message);
      const needsApproval = computeNeedsApproval(intent, isHighRisk);
      const riskLevel = computeRiskLevel(intent, confidence, isHighRisk);

      assert.strictEqual(needsApproval, expectedApproval, `needsApproval mismatch for: ${desc}`);
      assert.strictEqual(riskLevel, expectedRisk, `riskLevel mismatch for: ${desc}`);
    });
  }
});

// ============================================================
// Test: Canonical Fixtures
// ============================================================

describe('Canonical fixtures', () => {
  it('autoReply: general intent, low risk, no approval', () => {
    const { request, expectedResponse } = FIXTURES.autoReply;
    const isHighRisk = containsHighRiskLanguage(request.message_text);
    const needsApproval = computeNeedsApproval(expectedResponse.intent, isHighRisk);
    const riskLevel = computeRiskLevel(expectedResponse.intent, expectedResponse.confidence, isHighRisk);

    assert.strictEqual(isHighRisk, false);
    assert.strictEqual(needsApproval, expectedResponse.needsApproval);
    assert.strictEqual(riskLevel, expectedResponse.riskLevel);
  });

  it('approvalRequired: maintenance intent, high risk, needs approval', () => {
    const { request, expectedResponse } = FIXTURES.approvalRequired;
    const isHighRisk = containsHighRiskLanguage(request.message_text);
    const needsApproval = computeNeedsApproval(expectedResponse.intent, isHighRisk);
    const riskLevel = computeRiskLevel(expectedResponse.intent, expectedResponse.confidence, isHighRisk);

    assert.strictEqual(needsApproval, expectedResponse.needsApproval);
    assert.strictEqual(riskLevel, expectedResponse.riskLevel);
  });

  it('edgeUnknown: unknown intent, low confidence, medium risk', () => {
    const { request, expectedResponse } = FIXTURES.edgeUnknown;
    const isHighRisk = containsHighRiskLanguage(request.message_text);
    const needsApproval = computeNeedsApproval(expectedResponse.intent, isHighRisk);
    const riskLevel = computeRiskLevel(expectedResponse.intent, expectedResponse.confidence, isHighRisk);

    assert.strictEqual(isHighRisk, false);
    assert.strictEqual(needsApproval, expectedResponse.needsApproval);
    assert.strictEqual(riskLevel, expectedResponse.riskLevel);
  });
});

// ============================================================
// Test: n8n Webhook Payload Compatibility
// ============================================================

describe('n8n webhook payload', () => {
  const N8N_PAYLOAD = {
    message_text: 'The AC is broken',
    tenant_id: 'T123',
    house_id: 'H456',
    source: 'padsplit'
    // NOTE: correlation_id is optional - auto-generated if missing
  };

  it('validateRequest accepts n8n payload (correlation_id now optional)', () => {
    const error = validateRequest(N8N_PAYLOAD);
    assert.strictEqual(error, null);
  });

  it('n8n payload has all required fields', () => {
    assert.strictEqual(typeof N8N_PAYLOAD.message_text, 'string');
    assert.strictEqual(typeof N8N_PAYLOAD.tenant_id, 'string');
    assert.strictEqual(typeof N8N_PAYLOAD.house_id, 'string');
    assert.strictEqual(typeof N8N_PAYLOAD.source, 'string');
  });

  it('n8n payload triggers correct business logic (AC broken = maintenance)', () => {
    const isHighRisk = containsHighRiskLanguage(N8N_PAYLOAD.message_text);
    // Assuming LLM returns maintenance intent for "AC is broken"
    const expectedIntent = 'maintenance';
    const expectedConfidence = 0.9;

    const needsApproval = computeNeedsApproval(expectedIntent, isHighRisk);
    const riskLevel = computeRiskLevel(expectedIntent, expectedConfidence, isHighRisk);

    assert.strictEqual(isHighRisk, false);
    assert.strictEqual(needsApproval, true);
    assert.strictEqual(riskLevel, 'high');
  });
});

console.log('All tests defined. Run with: npm test');
