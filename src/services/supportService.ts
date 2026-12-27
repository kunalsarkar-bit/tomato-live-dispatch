import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { ILocationStore } from '../location/locationStore.js';
import type { AuthUser, DelayReasonCode, OrderRecord, OrderStatus } from '../types.js';
import { AppError } from '../utils/errors.js';
import { estimateEtaSeconds } from '../utils/geo.js';

export type SupportToolName =
  | 'get_order_progress'
  | 'diagnose_delay'
  | 'get_rider_telemetry'
  | 'get_dispatch_attempts';

export interface ToolCallTrace {
  tool: SupportToolName;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface DelayClassification {
  is_delayed: boolean;
  reason_code: DelayReasonCode;
  summary: string;
  details: {
    payment_status: string;
    has_active_assignment: boolean;
    rider_connectivity: 'NOT_APPLICABLE' | 'ONLINE' | 'OFFLINE';
    accepted_elapsed_seconds: number | null;
    picked_up_elapsed_seconds: number | null;
    latest_dispatch_outcome: string | null;
    expired_offer_count: number;
    has_valid_pending_offer: boolean;
  };
}

export interface SupportAnswerResult {
  order_id: string;
  status: OrderStatus;
  answer: string;
  delay_classification: DelayClassification;
  tool_calls: ToolCallTrace[];
  grounded: true;
  router_source: 'gemini' | 'deterministic';
  selected_tool: SupportToolName;
}

export class SupportService {
  private readonly prepDelayThresholdSec = 15 * 60;
  private readonly deliveryDelayThresholdSec = 30 * 60;

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly locationStore: ILocationStore
  ) {}

  public async ask(params: {
    actor: AuthUser;
    orderId: string;
    question: string;
  }): Promise<SupportAnswerResult> {
    // 1. Pre-routing ownership verification (404 for both unknown & unauthorized customer orders)
    const order = this.authorizeOrderAccess(params.actor, params.orderId);

    // 2. Determine intent/tool via Gemini function-calling router (if configured) or deterministic router
    const routing = await this.routeIntent(params.question);

    // 3. Execute real backend tools (never trusting model memory; strictly grounded in DB + LocationStore)
    const toolCalls: ToolCallTrace[] = [];

    const progress = await this.toolGetOrderProgress(order.id);
    toolCalls.push({
      tool: 'get_order_progress',
      args: { order_id: order.id },
      result: progress,
    });

    if (order.rider_id) {
      const telemetry = await this.toolGetRiderTelemetry(order.rider_id);
      toolCalls.push({
        tool: 'get_rider_telemetry',
        args: { rider_id: order.rider_id },
        result: telemetry,
      });
    }

    const attempts = this.toolGetDispatchAttempts(order.id);
    toolCalls.push({
      tool: 'get_dispatch_attempts',
      args: { order_id: order.id },
      result: attempts,
    });

    const delayClassification = await this.toolDiagnoseDelay(order);
    toolCalls.push({
      tool: 'diagnose_delay',
      args: { order_id: order.id },
      result: delayClassification as unknown as Record<string, unknown>,
    });

    const answer = this.buildGroundedAnswer(routing.tool, order, progress, delayClassification);

    return {
      order_id: order.id,
      status: order.status,
      answer,
      delay_classification: delayClassification,
      tool_calls: toolCalls,
      grounded: true,
      router_source: routing.source,
      selected_tool: routing.tool,
    };
  }

  public async diagnoseForAdmin(orderId: string): Promise<{
    order_id: string;
    status: OrderStatus;
    eta_seconds: number | null;
    delay_classification: DelayClassification;
  }> {
    const order = this.db.db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(orderId) as OrderRecord | undefined;
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    const classification = await this.toolDiagnoseDelay(order);
    const progress = await this.toolGetOrderProgress(orderId);
    return {
      order_id: order.id,
      status: order.status,
      eta_seconds: (progress.eta_seconds as number | null) ?? null,
      delay_classification: classification,
    };
  }

  private authorizeOrderAccess(actor: AuthUser, orderId: string): OrderRecord {
    const order = this.db.db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(orderId) as OrderRecord | undefined;
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    if (actor.role === 'admin') return order;
    if (actor.role === 'customer' && order.customer_id === actor.sub) return order;
    if (actor.role === 'restaurant' && order.restaurant_id === actor.sub) return order;
    if (actor.role === 'rider' && order.rider_id === actor.sub) return order;

    // Return 404 to prevent order-ID enumeration across customers
    throw new AppError(404, 'NOT_FOUND', 'Order not found');
  }

  private async toolGetOrderProgress(orderId: string): Promise<Record<string, unknown>> {
    const order = this.db.db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(orderId) as unknown as OrderRecord;

    const riderLoc = order.rider_id ? await this.locationStore.getCurrent(order.rider_id) : null;
    const etaSeconds = estimateEtaSeconds({
      status: order.status,
      pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
      delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
      riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      riderSpeedMps: riderLoc?.speedMps ?? null,
      surgeMultiplier: order.surge_multiplier,
    });

    const events = this.db.db
      .prepare(
        'SELECT from_status, to_status, reason, created_at FROM order_events WHERE order_id = ? ORDER BY id ASC'
      )
      .all(orderId) as Array<{
      from_status: string | null;
      to_status: string;
      reason: string;
      created_at: number;
    }>;

    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      eta_seconds: etaSeconds,
      placed_at: new Date(order.placed_at).toISOString(),
      timeline_count: events.length,
    };
  }

  private async toolGetRiderTelemetry(riderId: string): Promise<Record<string, unknown>> {
    const rider = this.db.db
      .prepare('SELECT id, online, capacity, active_orders_count, last_seen_at FROM riders WHERE id = ?')
      .get(riderId) as
      | {
          id: string;
          online: number;
          capacity: number;
          active_orders_count: number;
          last_seen_at: number | null;
        }
      | undefined;

    const live = await this.locationStore.getCurrent(riderId);
    return {
      rider_id: riderId,
      online: live !== null && rider?.online === 1,
      location: live ? { lat: live.lat, lng: live.lng } : null,
      last_seen_at: live ? new Date(live.lastSeenAt).toISOString() : rider?.last_seen_at ? new Date(rider.last_seen_at).toISOString() : null,
    };
  }

  private toolGetDispatchAttempts(orderId: string): Record<string, unknown> {
    const now = Date.now();
    const attempts = this.db.db
      .prepare(
        'SELECT rider_id, outcome, detail, created_at FROM dispatch_attempts WHERE order_id = ? ORDER BY id DESC LIMIT 10'
      )
      .all(orderId) as Array<{
      rider_id: string | null;
      outcome: string;
      detail: string | null;
      created_at: number;
    }>;

    const expiredCountRow = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM delivery_offers WHERE order_id = ? AND status = 'EXPIRED'`
      )
      .get(orderId) as { cnt: number };

    const validPendingOffer = this.db.db
      .prepare(
        `SELECT id FROM delivery_offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ? LIMIT 1`
      )
      .get(orderId, now) as { id: string } | undefined;

    return {
      attempt_count: attempts.length,
      latest_outcome: attempts[0]?.outcome ?? null,
      expired_offer_count: expiredCountRow.cnt,
      has_valid_pending_offer: Boolean(validPendingOffer),
      recent_attempts: attempts,
    };
  }

  private async toolDiagnoseDelay(order: OrderRecord): Promise<DelayClassification> {
    const now = Date.now();
    const hasActiveAssignment = order.rider_id !== null && ['READY', 'PICKED_UP'].includes(order.status);

    let riderConnectivity: 'NOT_APPLICABLE' | 'ONLINE' | 'OFFLINE' = 'NOT_APPLICABLE';
    if (hasActiveAssignment && order.rider_id) {
      const live = await this.locationStore.getCurrent(order.rider_id);
      riderConnectivity = live ? 'ONLINE' : 'OFFLINE';
    }

    const acceptedElapsedSeconds =
      order.accepted_at !== null ? Math.max(0, Math.floor((now - order.accepted_at) / 1000)) : null;
    const pickedUpElapsedSeconds =
      order.picked_up_at !== null ? Math.max(0, Math.floor((now - order.picked_up_at) / 1000)) : null;

    const attemptsInfo = this.toolGetDispatchAttempts(order.id);
    const latestOutcome = (attemptsInfo.latest_outcome as string | null) ?? null;
    const expiredOfferCount = attemptsInfo.expired_offer_count as number;
    const hasValidPendingOffer = attemptsInfo.has_valid_pending_offer as boolean;

    const details = {
      payment_status: order.payment_status,
      has_active_assignment: hasActiveAssignment,
      rider_connectivity: riderConnectivity,
      accepted_elapsed_seconds: acceptedElapsedSeconds,
      picked_up_elapsed_seconds: pickedUpElapsedSeconds,
      latest_dispatch_outcome: latestOutcome,
      expired_offer_count: expiredOfferCount,
      has_valid_pending_offer: hasValidPendingOffer,
    };

    if (order.status === 'CANCELLED') {
      return {
        is_delayed: false,
        reason_code: 'ORDER_CANCELLED',
        summary: 'Order was cancelled and is no longer active.',
        details,
      };
    }

    if (order.status === 'DELIVERED') {
      return {
        is_delayed: false,
        reason_code: 'NO_DELAY',
        summary: 'Order has been delivered.',
        details,
      };
    }

    if (hasActiveAssignment && riderConnectivity === 'OFFLINE') {
      return {
        is_delayed: true,
        reason_code: 'RIDER_OFFLINE_OR_STALLED',
        summary: 'Assigned rider has not sent a location update in over 60 seconds (offline).',
        details,
      };
    }

    if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
      return {
        is_delayed: true,
        reason_code: 'AWAITING_PAYMENT',
        summary: `Order is waiting for payment confirmation (payment status: ${order.payment_status}).`,
        details,
      };
    }

    if (
      order.status === 'ACCEPTED' &&
      acceptedElapsedSeconds !== null &&
      acceptedElapsedSeconds >= this.prepDelayThresholdSec
    ) {
      return {
        is_delayed: true,
        reason_code: 'RESTAURANT_PREP_DELAY',
        summary: `Restaurant preparation has exceeded ${Math.floor(this.prepDelayThresholdSec / 60)} minutes.`,
        details,
      };
    }

    if (order.status === 'READY' && !hasActiveAssignment && !hasValidPendingOffer) {
      if (latestOutcome === 'NO_AVAILABLE_RIDER') {
        return {
          is_delayed: true,
          reason_code: 'NO_AVAILABLE_RIDERS',
          summary: 'Food is ready, but no eligible nearby rider had free capacity during the latest dispatch search.',
          details,
        };
      }
      if (expiredOfferCount > 0 || latestOutcome === 'OFFER_EXPIRED') {
        return {
          is_delayed: true,
          reason_code: 'RIDER_OFFER_TIMEOUT',
          summary: `Food is ready, and ${expiredOfferCount} delivery offer(s) timed out before a rider accepted.`,
          details,
        };
      }
    }

    if (
      order.status === 'PICKED_UP' &&
      pickedUpElapsedSeconds !== null &&
      pickedUpElapsedSeconds >= this.deliveryDelayThresholdSec
    ) {
      return {
        is_delayed: true,
        reason_code: 'TRAFFIC_OR_TRANSIT_DELAY',
        summary: `In-transit duration has exceeded ${Math.floor(this.deliveryDelayThresholdSec / 60)} minutes.`,
        details,
      };
    }

    return {
      is_delayed: false,
      reason_code: 'NO_DELAY',
      summary: `Order is currently ${order.status} and progressing normally.`,
      details,
    };
  }

  private async routeIntent(
    question: string
  ): Promise<{ tool: SupportToolName; source: 'gemini' | 'deterministic' }> {
    const q = question.toLowerCase();
    const deterministicTool: SupportToolName =
      q.includes('late') || q.includes('delay') || q.includes('why') || q.includes('slow') || q.includes('taking')
        ? 'diagnose_delay'
        : 'get_order_progress';

    if (!this.config.geminiApiKey) {
      return { tool: deterministicTool, source: 'deterministic' };
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(
        this.config.geminiApiKey
      )}`;

      const body = {
        contents: [
          {
            role: 'user',
            parts: [{ text: `Select the best read-only support tool for this customer question: ${question}` }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_order_progress',
                description: 'Look up current order status, rider assignment, location, and ETA.',
                parameters: { type: 'object', properties: {} },
              },
              {
                name: 'diagnose_delay',
                description: 'Diagnose why an order is late or delayed using payment, prep, dispatch, and rider telemetry.',
                parameters: { type: 'object', properties: {} },
              },
            ],
          },
        ],
        toolConfig: {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: ['get_order_progress', 'diagnose_delay'],
          },
        },
      };

      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!resp.ok) {
        return { tool: deterministicTool, source: 'deterministic' };
      }
      const data = (await resp.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ functionCall?: { name?: string } }> };
        }>;
      };
      const fnName = data.candidates?.[0]?.content?.parts?.find((p) => p.functionCall?.name)?.functionCall?.name;
      if (fnName === 'get_order_progress' || fnName === 'diagnose_delay') {
        return { tool: fnName, source: 'gemini' };
      }
    } catch {
      // Fallback cleanly to deterministic tool routing
    }

    return { tool: deterministicTool, source: 'deterministic' };
  }

  private buildGroundedAnswer(
    tool: SupportToolName,
    order: OrderRecord,
    progress: Record<string, unknown>,
    delay: DelayClassification
  ): string {
    const parts: string[] = [];
    const etaSec = progress.eta_seconds as number | null;

    switch (order.status) {
      case 'PLACED':
        parts.push(`Order ${order.id} is currently PLACED.`);
        if (order.payment_status === 'PENDING') {
          parts.push('Payment confirmation is still pending.');
        } else if (order.payment_status === 'SUCCEEDED') {
          parts.push('Payment succeeded and the order is awaiting restaurant acceptance.');
        } else {
          parts.push('Payment did not succeed.');
        }
        break;
      case 'ACCEPTED':
        parts.push(`Order ${order.id} has been ACCEPTED by the restaurant and is being prepared.`);
        break;
      case 'READY':
        if (order.rider_id) {
          parts.push(`Order ${order.id} is READY and rider ${order.rider_id} is assigned to pick it up.`);
        } else {
          parts.push(`Order ${order.id} is READY and awaiting rider assignment.`);
        }
        break;
      case 'PICKED_UP':
        parts.push(`Order ${order.id} has been PICKED_UP by rider ${order.rider_id} and is on the way.`);
        break;
      case 'DELIVERED':
        parts.push(`Order ${order.id} has been DELIVERED.`);
        break;
      case 'CANCELLED':
        parts.push(`Order ${order.id} was CANCELLED.`);
        break;
    }

    if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED' && etaSec !== null) {
      const mins = Math.max(1, Math.ceil(etaSec / 60));
      parts.push(`Estimated arrival in about ${mins} min (${etaSec}s).`);
    }

    if (tool === 'diagnose_delay' || delay.is_delayed) {
      parts.push(`Delay diagnosis [${delay.reason_code}]: ${delay.summary}`);
    }

    return parts.join(' ');
  }
}
