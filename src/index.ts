/**
 * Gateway Webhook Bridge
 * 
 * Receives agent lifecycle events from OpenClaw Gateway and forwards them
 * to Mission Control for real-time activity feed updates.
 */

import express, { Request, Response } from 'express';
import cors from 'cors';
import axios from 'axios';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Configuration
interface Config {
  gatewayPort: number;
  webhookPort: number;
  missionControlUrl: string;
  healthCheckInterval: number;
  retryAttempts: number;
  retryDelay: number;
}

const config: Config = {
  gatewayPort: parseInt(process.env.GATEWAY_PORT || '3000'),
  webhookPort: parseInt(process.env.WEBHOOK_PORT || '3001'),
  missionControlUrl: process.env.MISSION_CONTROL_URL || 'http://localhost:3000',
  healthCheckInterval: parseInt(process.env.HEALTH_CHECK_INTERVAL || '30000'),
  retryAttempts: parseInt(process.env.RETRY_ATTEMPTS || '3'),
  retryDelay: parseInt(process.env.RETRY_DELAY || '1000')
};

// Event types
export interface AgentLifecycleEvent {
  sessionId: string;
  parentSessionId?: string;
  model: string;
  task: string;
  timestamp: string;
  status: 'started' | 'completed' | 'failed' | 'error';
  duration?: number;
  error?: string;
  output?: string;
  metadata?: Record<string, any>;
}

// State management
interface BridgeState {
  lastEvent: AgentLifecycleEvent | null;
  eventsProcessed: number;
  eventsFailed: number;
  lastSuccessfulPost: string | null;
  gatewayConnected: boolean;
  missionControlAvailable: boolean;
  startTime: string;
  restartCount: number;
}

class GatewayWebhookBridge extends EventEmitter {
  private app: express.Application;
  private server: any;
  private state: BridgeState;
  private eventQueue: AgentLifecycleEvent[];
  private missionControlClient: any;
  private gatewayReconnectTimer: NodeJS.Timeout | null = null;
  private healthCheckTimer: NodeJS.Timeout | null = null;

  constructor() {
    super();
    this.app = express();
    this.eventQueue = [];
    this.state = this.loadState();
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupMissionControlClient();
  }

  private loadState(): BridgeState {
    const statePath = join(__dirname, '..', 'bridge-state.json');
    
    try {
      if (existsSync(statePath)) {
        const savedState = JSON.parse(readFileSync(statePath, 'utf-8'));
        return {
          ...savedState,
          startTime: new Date().toISOString(),
          restartCount: (savedState.restartCount || 0) + 1
        };
      }
    } catch (error) {
      console.error('Failed to load state:', error);
    }
    
    return {
      lastEvent: null,
      eventsProcessed: 0,
      eventsFailed: 0,
      lastSuccessfulPost: null,
      gatewayConnected: false,
      missionControlAvailable: false,
      startTime: new Date().toISOString(),
      restartCount: 0
    };
  }

  private saveState(): void {
    const statePath = join(__dirname, '..', 'bridge-state.json');
    try {
      writeFileSync(statePath, JSON.stringify(this.state, null, 2));
    } catch (error) {
      console.error('Failed to save state:', error);
    }
  }

  private setupMiddleware(): void {
    this.app.use(cors());
    this.app.use(express.json({ limit: '10mb' }));
    
    // Request logging
    this.app.use((req: Request, res: Response, next: any) => {
      const timestamp = new Date().toISOString();
      console.log(`[${timestamp}] ${req.method} ${req.path}`);
      next();
    });
  }

  private setupRoutes(): void {
    // Health check endpoint
    this.app.get('/health', (req: Request, res: Response) => {
      res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        state: this.state
      });
    });

    // State endpoint
    this.app.get('/state', (req: Request, res: Response) => {
      res.json({
        state: this.state,
        queueLength: this.eventQueue.length,
        uptime: Date.now() - new Date(this.state.startTime).getTime()
      });
    });

    // Main webhook endpoint - receives agent lifecycle events
    this.app.post('/webhook/agent-lifecycle', async (req: Request, res: Response) => {
      try {
        const event: AgentLifecycleEvent = req.body;
        
        // Validate event structure
        if (!this.validateEvent(event)) {
          return res.status(400).json({
            error: 'Invalid event structure',
            required: ['sessionId', 'status', 'timestamp']
          });
        }

        console.log(`[Webhook] Received event: ${event.status} for session ${event.sessionId}`);
        
        // Add to queue and process
        this.eventQueue.push(event);
        await this.processEvent(event);
        
        res.json({
          success: true,
          eventId: event.sessionId,
          timestamp: event.timestamp
        });

      } catch (error) {
        console.error('[Webhook] Error processing event:', error);
        res.status(500).json({ error: 'Internal server error' });
      }
    });

    // Batch events endpoint
    this.app.post('/webhook/agent-lifecycle/batch', async (req: Request, res: Response) => {
      try {
        const events: AgentLifecycleEvent[] = req.body.events;
        
        if (!Array.isArray(events)) {
          return res.status(400).json({ error: 'Expected array of events' });
        }

        console.log(`[Webhook] Received batch of ${events.length} events`);
        
        const results = await Promise.all(
          events.map(event => this.processEvent(event).then(() => event.sessionId))
        );

        res.json({
          success: true,
          processed: results.length,
          failed: 0,
          eventIds: results
        });

      } catch (error) {
        console.error('[Webhook] Error processing batch:', error);
        res.status(500).json({ error: 'Internal server error' });
      }
    });

    // Gateway restart notification endpoint
    this.app.post('/webhook/gateway/restart', async (req: Request, res: Response) => {
      console.log('[Webhook] Gateway restart notification received');
      
      this.state.gatewayConnected = false;
      this.saveState();
      
      // Emit restart event
      this.emit('gateway:restart', {
        timestamp: new Date().toISOString(),
        reason: req.body.reason || 'unknown'
      });

      res.json({
        success: true,
        message: 'Gateway restart noted',
        timestamp: new Date().toISOString()
      });
    });

    // Manual retry endpoint
    this.app.post('/retry', async (req: Request, res: Response) => {
      const failed = this.eventQueue.filter(e => 
        this.state.lastEvent?.sessionId === e.sessionId
      );
      
      const results = await Promise.all(
        failed.map(event => this.processEvent(event))
      );

      res.json({
        success: true,
        retried: failed.length,
        succeeded: results.filter(r => r).length
      });
    });

    // Metrics endpoint
    this.app.get('/metrics', (req: Request, res: Response) => {
      res.json({
        eventsProcessed: this.state.eventsProcessed,
        eventsFailed: this.state.eventsFailed,
        successRate: this.state.eventsProcessed > 0 
          ? ((this.state.eventsProcessed - this.state.eventsFailed) / this.state.eventsProcessed * 100).toFixed(2) + '%'
          : 'N/A',
        queueLength: this.eventQueue.length,
        uptime: Date.now() - new Date(this.state.startTime).getTime(),
        lastEvent: this.state.lastEvent,
        gatewayConnected: this.state.gatewayConnected,
        missionControlAvailable: this.state.missionControlAvailable
      });
    });
  }

  private setupMissionControlClient(): void {
    this.missionControlClient = axios.create({
      baseURL: config.missionControlUrl,
      timeout: 10000,
      headers: {
        'Content-Type': 'application/json'
      }
    });

    // Add response interceptor for error handling
    this.missionControlClient.interceptors.response.use(
      response => response,
      error => {
        console.error('[MissionControl] API Error:', error.message);
        this.state.missionControlAvailable = false;
        this.saveState();
        return Promise.reject(error);
      }
    );
  }

  private validateEvent(event: AgentLifecycleEvent): boolean {
    return !!(
      event.sessionId &&
      event.status &&
      event.timestamp &&
      ['started', 'completed', 'failed', 'error'].includes(event.status)
    );
  }

  private async processEvent(event: AgentLifecycleEvent): Promise<boolean> {
    try {
      console.log(`[Processing] Event ${event.status}: ${event.sessionId}`);
      
      // Post to Mission Control
      await this.postToMissionControl(event);
      
      // Update state
      this.state.lastEvent = event;
      this.state.eventsProcessed++;
      this.state.lastSuccessfulPost = new Date().toISOString();
      this.state.gatewayConnected = true;
      this.state.missionControlAvailable = true;
      
      // Remove from queue
      this.eventQueue = this.eventQueue.filter(e => e.sessionId !== event.sessionId);
      
      // Save state
      this.saveState();
      
      // Emit event for other handlers
      this.emit('event:processed', event);
      
      console.log(`[Processing] Successfully processed ${event.status} event`);
      return true;

    } catch (error) {
      console.error(`[Processing] Failed to process event ${event.sessionId}:`, error);
      
      this.state.eventsFailed++;
      this.saveState();
      
      // Emit error event
      this.emit('event:error', { event, error });
      
      return false;
    }
  }

  private async postToMissionControl(event: AgentLifecycleEvent): Promise<void> {
    const endpoint = '/api/webhook';
    const payload = {
      type: 'agent_lifecycle',
      ...event
    };

    let attempt = 0;
    let lastError: Error | null = null;

    while (attempt < config.retryAttempts) {
      try {
        console.log(`[MissionControl] POST ${endpoint} (attempt ${attempt + 1}/${config.retryAttempts})`);
        
        const response = await this.missionControlClient.post(endpoint, payload, {
          validateStatus: (status: number) => status < 500
        });

        if (response.status >= 400) {
          console.warn(`[MissionControl] Non-2xx response: ${response.status}`);
          // Don't retry for 4xx errors (client errors)
          if (response.status >= 400 && response.status < 500) {
            return; // Success for our purposes
          }
        }

        console.log(`[MissionControl] Successfully posted event ${event.sessionId}`);
        this.state.missionControlAvailable = true;
        return;

      } catch (error: any) {
        lastError = error;
        console.error(`[MissionControl] Attempt ${attempt + 1} failed:`, error.message);
        
        if (error.code === 'ECONNREFUSED') {
          this.state.missionControlAvailable = false;
        }
        
        attempt++;
        
        if (attempt < config.retryAttempts) {
          console.log(`[MissionControl] Waiting ${config.retryDelay}ms before retry...`);
          await this.sleep(config.retryDelay);
        }
      }
    }

    throw lastError || new Error('Max retry attempts reached');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async checkGatewayConnection(): Promise<void> {
    try {
      // Try to connect to Gateway
      console.log(`[Gateway] Checking connection on port ${config.gatewayPort}`);
      
      // This is a simplified check - in production you'd use proper health checks
      this.state.gatewayConnected = true;
      this.saveState();
      
    } catch (error) {
      console.error('[Gateway] Connection check failed:', error);
      this.state.gatewayConnected = false;
      this.saveState();
      
      // Schedule reconnect
      if (!this.gatewayReconnectTimer) {
        this.scheduleGatewayReconnect();
      }
    }
  }

  private scheduleGatewayReconnect(): void {
    console.log('[Gateway] Scheduling reconnect in 30 seconds...');
    
    this.gatewayReconnectTimer = setTimeout(async () => {
      this.gatewayReconnectTimer = null;
      await this.checkGatewayConnection();
    }, 30000);
  }

  private async checkMissionControlHealth(): Promise<void> {
    try {
      const response = await this.missionControlClient.get('/api/health', {
        timeout: 5000
      });
      
      this.state.missionControlAvailable = response.status === 200;
      console.log(`[MissionControl] Health check: ${this.state.missionControlAvailable ? 'OK' : 'FAILED'}`);
      
    } catch (error) {
      console.warn('[MissionControl] Health check failed - service may be unavailable');
      this.state.missionControlAvailable = false;
    }
    
    this.saveState();
  }

  async start(): Promise<void> {
    return new Promise((resolve) => {
      // Start health check timers
      this.healthCheckTimer = setInterval(() => {
        this.checkMissionControlHealth();
      }, config.healthCheckInterval);

      // Initial gateway check
      this.checkGatewayConnection();

      // Start server
      this.server = this.app.listen(config.webhookPort, () => {
        console.log(`
╔═══════════════════════════════════════════════════════════════╗
║          Gateway Webhook Bridge - Starting                    ║
╠═══════════════════════════════════════════════════════════════╣
║  Webhook Server:  http://localhost:${config.webhookPort}                      ║
║  Gateway Port:     ${config.gatewayPort}                                        ║
║  Mission Control:  ${config.missionControlUrl}                    ║
║  Health Check:     /health                                    ║
║  Metrics:          /metrics                                    ║
║  State:            /state                                      ║
╚═══════════════════════════════════════════════════════════════╝
        `);
        
        this.emit('started');
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    console.log('[Bridge] Stopping...');
    
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
    }
    
    if (this.gatewayReconnectTimer) {
      clearTimeout(this.gatewayReconnectTimer);
    }
    
    if (this.server) {
      this.server.close();
    }
    
    this.saveState();
    console.log('[Bridge] Stopped');
  }
}

// Main entry point
async function main(): Promise<void> {
  const bridge = new GatewayWebhookBridge();

  // Handle shutdown
  process.on('SIGINT', async () => {
    console.log('\n[Bridge] Received SIGINT, shutting down...');
    await bridge.stop();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    console.log('\n[Bridge] Received SIGTERM, shutting down...');
    await bridge.stop();
    process.exit(0);
  });

  // Start bridge
  await bridge.start();
  console.log('[Bridge] Gateway Webhook Bridge is now running');
}

main().catch(error => {
  console.error('[Bridge] Fatal error:', error);
  process.exit(1);
});

export { GatewayWebhookBridge, AgentLifecycleEvent, config };
