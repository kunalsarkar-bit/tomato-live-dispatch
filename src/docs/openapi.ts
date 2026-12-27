export function buildOpenApiSpec(serverUrl = '/'): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live — Order Dispatch & Live Tracking API',
      version: '1.0.0',
      description:
        'City-scale real-time food delivery dispatch, geospatial rider location ingestion, SSE live tracking with dynamic ETA, HMAC-signed payment webhooks, grounded AI support, route batching, surge-aware assignment, and rate limiting.',
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'request_id'],
              properties: {
                code: { type: 'string', example: 'VALIDATION_ERROR' },
                message: { type: 'string' },
                details: { nullable: true },
                request_id: { type: 'string' },
              },
            },
          },
        },
        LatLng: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90, example: 12.9716 },
            lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 },
          },
        },
        OrderItem: {
          type: 'object',
          required: ['name', 'quantity', 'price'],
          properties: {
            item_id: { type: 'string' },
            name: { type: 'string', example: 'Margherita Pizza' },
            quantity: { type: 'integer', minimum: 1, example: 2 },
            price: { type: 'integer', minimum: 0, example: 299 },
          },
        },
        Order: {
          type: 'object',
          required: ['id', 'status', 'total'],
          properties: {
            id: { type: 'string', example: 'ord_1a2b3c4d5e6f' },
            customer_id: { type: 'string' },
            restaurant_id: { type: 'string' },
            rider_id: { type: 'string', nullable: true },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            payment_status: {
              type: 'string',
              enum: ['PENDING', 'SUCCEEDED', 'FAILED'],
            },
            items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
            total: { type: 'integer', example: 598 },
            pickup_location: { $ref: '#/components/schemas/LatLng' },
            delivery_location: { $ref: '#/components/schemas/LatLng' },
            eta_seconds: { type: 'integer', nullable: true },
            eta_at: { type: 'string', format: 'date-time', nullable: true },
            surge_multiplier: { type: 'number', example: 1.0 },
            batch_id: { type: 'string', nullable: true },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['Ops'],
          summary: 'Health check',
          responses: { '200': { description: 'Service is healthy' } },
        },
      },
      '/api/ops/metrics': {
        get: {
          tags: ['Ops'],
          summary: 'Operational dispatch, surge, and batching metrics',
          responses: { '200': { description: 'Live operational metrics' } },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register a customer, restaurant, or rider',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['role', 'name'],
                  properties: {
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                    name: { type: 'string' },
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string', minLength: 6 },
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    capacity: { type: 'integer', minimum: 1 },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Registered actor and JWT token' },
            '400': { description: 'Validation error' },
          },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login with email and password',
          responses: { '200': { description: 'JWT token' }, '401': { description: 'Unauthorized' } },
        },
      },
      '/api/me': {
        get: {
          tags: ['Auth'],
          security: [{ bearerAuth: [] }],
          summary: 'Inspect current authenticated actor',
          responses: { '200': { description: 'Actor identity' } },
        },
      },
      '/api/eval/actors': {
        post: {
          tags: ['Evaluation'],
          summary: 'Provision evaluation riders, restaurants, and customers with JWTs (flag-gated)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['riders', 'restaurants', 'customers', 'near'],
                  properties: {
                    riders: { type: 'integer', minimum: 0 },
                    restaurants: { type: 'integer', minimum: 0 },
                    customers: { type: 'integer', minimum: 0 },
                    near: { $ref: '#/components/schemas/LatLng' },
                    rider_capacity: { type: 'integer', minimum: 1, default: 2 },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Provisioned actors and tokens' } },
        },
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          security: [{ bearerAuth: [] }],
          summary: 'Create an order idempotently',
          parameters: [
            {
              in: 'header',
              name: 'Idempotency-Key',
              required: true,
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
                    total: { type: 'integer' },
                    delivery_location: { $ref: '#/components/schemas/LatLng' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Order created' },
            '409': { description: 'Idempotency conflict' },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          security: [{ bearerAuth: [] }],
          summary: 'Get order details',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Order JSON' }, '404': { description: 'Not found' } },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          security: [{ bearerAuth: [] }],
          summary: 'Transition order state (ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED)',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: {
                      type: 'string',
                      enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Updated order' },
            '409': { description: 'Illegal transition or payment required' },
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Tracking'],
          security: [{ bearerAuth: [] }],
          summary: 'Subscribe to real-time SSE order status, rider location, and ETA updates',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'text/event-stream SSE stream',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          security: [{ bearerAuth: [] }],
          summary: 'Ingest rider GPS ping (5s cadence; riders silent >60s go offline)',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    speed: { type: 'number' },
                    heading: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Location ingested' } },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Dispatch'],
          security: [{ bearerAuth: [] }],
          summary: 'List active dispatch offers for a rider',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Active offers' } },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Dispatch'],
          security: [{ bearerAuth: [] }],
          summary: 'Accept a dispatch offer atomically within 30s timeout',
          parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
            { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'Already assigned or capacity exceeded' },
            '410': { description: 'Offer expired' },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/reject': {
        post: {
          tags: ['Dispatch'],
          security: [{ bearerAuth: [] }],
          summary: 'Reject a dispatch offer and trigger immediate re-dispatch',
          parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
            { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Offer rejected' } },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'HMAC-SHA256 signed payment provider webhook',
          parameters: [
            {
              in: 'header',
              name: 'X-Signature',
              required: true,
              schema: { type: 'string', example: 't=1735000000,v1=...' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                    data: {
                      type: 'object',
                      required: ['order_id', 'amount'],
                      properties: {
                        order_id: { type: 'string' },
                        amount: { type: 'integer' },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Webhook processed idempotently' },
            '401': { description: 'Invalid or expired signature' },
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['Support'],
          security: [{ bearerAuth: [] }],
          summary: 'Grounded AI support answering order progress and delay reasons via tool calls',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['order_id', 'question'],
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string', example: 'Why is my order late?' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Grounded answer with delay classification and tool call trace' },
            '429': { description: 'Rate limited' },
          },
        },
      },
      '/api/admin/orders/{id}/delay': {
        get: {
          tags: ['Support'],
          security: [{ bearerAuth: [] }],
          summary: 'Admin delay classification diagnostics',
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Delay diagnostics' } },
        },
      },
    },
  };
}
