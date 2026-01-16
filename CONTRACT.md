# /evaluate-message Contract

## Endpoint
```
POST /evaluate-message
Content-Type: application/json
```

## Request

| Field | Type | Required | Constraints |
|-------|------|----------|-------------|
| `correlation_id` | string | no | auto-generated if missing |
| `source` | string | yes | non-empty |
| `house_id` | string | yes | non-empty |
| `tenant_id` | string | yes | non-empty |
| `message_text` | string | yes | non-empty, max 2000 chars |

## Response

| Field | Type | Description |
|-------|------|-------------|
| `needsApproval` | boolean | Whether human review is required |
| `intent` | string | One of: `maintenance`, `billing`, `general`, `unknown` |
| `confidence` | number | 0.0 - 1.0 |
| `draftReply` | string | Suggested response text |
| `riskLevel` | string | One of: `high`, `medium`, `low` |
| `correlation_id` | string | Echoed from request |

## Business Rules

### needsApproval
- `true` if intent is `maintenance` or `billing`
- `true` if high-risk language detected (overrides intent)
- `false` otherwise

### riskLevel
| Condition | Level |
|-----------|-------|
| High-risk language detected | `high` |
| Intent is `maintenance` | `high` |
| Intent is `billing` | `medium` |
| Confidence < 0.7 | `medium` |
| Otherwise | `low` |

### High-Risk Keywords
```
lawyer, sue, legal, threat, police,
urgent, emergency, fire, flood, gas leak, dangerous
```

## Examples

### 1. Auto-Reply (general, low risk)
**Request:**
```json
{
  "correlation_id": "abc-123",
  "source": "sms",
  "house_id": "house-1",
  "tenant_id": "tenant-1",
  "message_text": "Thanks for your help!"
}
```
**Response:**
```json
{
  "needsApproval": false,
  "intent": "general",
  "confidence": 0.92,
  "draftReply": "You're welcome! Let us know if you need anything else.",
  "riskLevel": "low",
  "correlation_id": "abc-123"
}
```

### 2. Approval Required (maintenance, high risk)
**Request:**
```json
{
  "correlation_id": "def-456",
  "source": "sms",
  "house_id": "house-2",
  "tenant_id": "tenant-2",
  "message_text": "The kitchen sink is leaking badly"
}
```
**Response:**
```json
{
  "needsApproval": true,
  "intent": "maintenance",
  "confidence": 0.88,
  "draftReply": "Thank you for reporting this issue. Our maintenance team will review and follow up.",
  "riskLevel": "high",
  "correlation_id": "def-456"
}
```

### 3. Edge Case (unknown, low confidence)
**Request:**
```json
{
  "correlation_id": "ghi-789",
  "source": "sms",
  "house_id": "house-3",
  "tenant_id": "tenant-3",
  "message_text": "asdfghjkl"
}
```
**Response:**
```json
{
  "needsApproval": false,
  "intent": "unknown",
  "confidence": 0.45,
  "draftReply": "I'm not sure I understood your message. Could you please clarify?",
  "riskLevel": "medium",
  "correlation_id": "ghi-789"
}
```
