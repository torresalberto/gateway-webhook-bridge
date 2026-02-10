# Gateway Webhook Bridge

Connects OpenClaw Gateway to Mission Control via webhooks for real-time agent lifecycle event tracking.

## Overview

The Gateway Webhook Bridge is a lightweight service that:
- Receives agent lifecycle events from OpenClaw Gateway
- Forwards events to Mission Control `/api/webhook` endpoint
- Maintains real-time activity feed with status updates
- Handles Gateway restarts and reconnections
- Provides monitoring and metrics

## Architecture

```
┌─────────────────┐     ┌───────────────────────┐     ┌─────────────────────┐
│  OpenClaw       │────▶│  Gateway Webhook      │────▶│  Mission Control   │
│  Gateway        │     │  Bridge (Port 3001)  │     │  (Port 3000)       │
│  (Port 3000)    │     │                       │     │  /api/webhook      │
└─────────────────┘     └───────────────────────┘     └─────────────────────┘
                              │
                              ▼
                       ┌────────────────┐
                       │  Activity Feed │
                       │  Real-time     │
                       │  Updates       │
                       └────────────────┘
```

## Features

- **Agent Lifecycle Tracking**: Monitors agent start, complete, fail, and error events
- **Real-time Updates**: Posts to Mission Control immediately on event receipt
- **Retry Logic**: Automatic retries with exponential backoff
- **Queue Management**: In-memory queue for handling bursts of events
- **Health Monitoring**: Built-in health checks and metrics
- **Gateway Reconnection**: Automatic reconnection handling for Gateway restarts
- **State Persistence**: Saves state to survive restarts

## Installation

```bash
# Install dependencies
cd gateway-webhook-bridge
npm install

# Build TypeScript
npm run build

# Start the service
npm start
```

## Configuration

Environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `GATEWAY_PORT` | `3000` | OpenClaw Gateway port |
| `WEBHOOK_PORT` | `3001` | Webhook bridge listening port |
| `MISSION_CONTROL_URL` | `http://localhost:3000` | Mission Control base URL |
| `HEALTH_CHECK_INTERVAL` | `30000` | Health check interval in ms |
| `RETRY_ATTEMPTS` | `3` | Number of retry attempts |
| `RETRY_DELAY` | `1000` | Retry delay in ms |

## API Endpoints

### POST /webhook/agent-lifecycle
Receive a single agent lifecycle event.

**Request Body:**
```json
{
  "sessionId": "agent_123456789",
  "parentSessionId": "director_123",
  "model": "nvidia/moonshotai/kimi-k2-instruct-0905",
  "task": "Research email marketing strategies",
  "timestamp": "2024-02-10T00:00:00.000Z",
  "status": "started",
  "duration": 12000,
  "error": null,
  "output": null
}
```

**Response:**
```json
{
  "success": true,
  "eventId": "agent_123456789",
  "timestamp": "2024-02-10T00:00:00.000Z"
}
```

### POST /webhook/agent-lifecycle/batch
Receive multiple events in a single request.

**Request Body:**
```json
{
  "events": [
    { /* event 1 */ },
    { /* event 2 */ }
  ]
}
```

### POST /webhook/gateway/restart
Notify the bridge that Gateway has restarted.

### GET /health
Health check endpoint.

### GET /metrics
Get bridge metrics.

**Response:**
```json
{
  "eventsProcessed": 150,
  "eventsFailed": 2,
  "successRate": "98.67%",
  "queueLength": 0,
  "uptime": 3600000,
  "gatewayConnected": true,
  "missionControlAvailable": true
}
```

### GET /state
Get current bridge state.

## Integration

### From Gateway

Gateway should POST lifecycle events to the bridge:

```typescript
async reportToBridge(event: AgentLifecycleEvent) {
  const response = await fetch('http://localhost:3001/webhook/agent-lifecycle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event)
  });
  return response.json();
}
```

### From Mission Control

Mission Control receives events at `/api/webhook`:

```typescript
// In mission-control/src/app/api/webhook/route.ts
export async function POST(request: NextRequest) {
  const webhook = await request.json();
  
  // Process agent lifecycle event
  await db.logActivity({
    sessionId: webhook.sessionId,
    type: webhook.status,
    model: webhook.model,
    task: webhook.task,
    timestamp: webhook.timestamp
  });
  
  return NextResponse.json({ success: true });
}
```

## Monitoring

### View Activity Feed

The Mission Control dashboard automatically updates via the activity feed:

```bash
# Start Mission Control
cd mission-control
npm run dev
```

### Check Bridge Status

```bash
# Health check
curl http://localhost:3001/health

# Metrics
curl http://localhost:3001/metrics

# State
curl http://localhost:3001/state
```

## Docker

### Build and Run

```bash
docker build -t gateway-webhook-bridge .
docker run -p 3001:3001 \
  -e MISSION_CONTROL_URL=http://mission-control:3000 \
  gateway-webhook-bridge
```

### Docker Compose

```yaml
version: '3.8'
services:
  gateway-webhook-bridge:
    build: ./gateway-webhook-bridge
    ports:
      - "3001:3001"
    environment:
      - MISSION_CONTROL_URL=http://mission-control:3000
      - GATEWAY_PORT=3000
    restart: unless-stopped

  mission-control:
    build: ./mission-control
    ports:
      - "3000:3000"
    depends_on:
      - gateway-webhook-bridge
```

## Troubleshooting

### Bridge not receiving events
- Check if Gateway is configured to POST to `http://localhost:3001/webhook/agent-lifecycle`
- Verify firewall rules allow traffic on port 3001
- Check bridge logs: `curl http://localhost:3001/health`

### Events not reaching Mission Control
- Verify Mission Control is running and accessible
- Check `/api/webhook` endpoint is correct
- Review retry attempts in metrics: `curl http://localhost:3001/metrics`

### Gateway reconnection issues
- Check gateway restart logs
- Verify health check interval is appropriate
- Review state: `curl http://localhost:3001/state`

## License

MIT
