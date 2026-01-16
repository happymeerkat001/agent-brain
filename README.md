# agent-brain

Minimal LLM evaluation service for PadSplit tenant messaging.

## Setup

```bash
npm install
cp .env.example .env
# Edit .env with your OpenAI API key
npm start
```

## Folder Structure

```
agent-brain/
├── index.js         # Main server
├── package.json
├── .env.example
└── README.md
```

## API

### POST /evaluate-message

**Request:**

```bash
curl -X POST http://localhost:3100/evaluate-message \
  -H "Content-Type: application/json" \
  -d '{
    "correlationId": "exec-abc-123",
    "source": "sms",
    "houseId": "house-456",
    "tenantId": "tenant-789",
    "messageText": "The kitchen sink is leaking badly and water is pooling on the floor"
  }'
```

**Response:**

```json
{
  "needsApproval": true,
  "intent": "maintenance",
  "confidence": 0.95,
  "draftReply": "Thank you for reporting this issue. We understand a leaking sink is urgent and have noted the water pooling concern. Our team will review this and follow up with next steps shortly.",
  "riskLevel": "high",
  "correlationId": "exec-abc-123"
}
```

### GET /health

```bash
curl http://localhost:3100/health
```

```json
{"status":"ok"}
```

## Business Rules (applied in code)

| Intent | needsApproval | riskLevel |
|--------|---------------|-----------|
| maintenance | true | high |
| payment | true | high |
| noise | false | low |
| general | false | low |
| unknown | false | low |
