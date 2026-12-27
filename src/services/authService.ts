import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { ILocationStore } from '../location/locationStore.js';
import type { AuthUser, LatLng, UserRole } from '../types.js';
import { generateId } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { jitterNear } from '../utils/geo.js';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      requestId?: string;
      rawBody?: Buffer;
    }
  }
}

export interface JwtClaims extends AuthUser {
  iat?: number;
  exp?: number;
}

export class AuthService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly locationStore: ILocationStore
  ) {}

  public signToken(user: AuthUser, expiresInSeconds = 86_400): string {
    return jwt.sign(
      { sub: user.sub, role: user.role, name: user.name },
      this.config.jwtSecret,
      { algorithm: 'HS256', expiresIn: expiresInSeconds }
    );
  }

  public verifyToken(token: string): JwtClaims {
    try {
      const decoded = jwt.verify(token, this.config.jwtSecret, {
        algorithms: ['HS256'],
      }) as jwt.JwtPayload;

      if (
        !decoded ||
        typeof decoded.sub !== 'string' ||
        !decoded.sub ||
        typeof decoded.role !== 'string' ||
        !['customer', 'restaurant', 'rider', 'admin'].includes(decoded.role)
      ) {
        throw new AppError(401, 'INVALID_TOKEN', 'Invalid JWT claims');
      }

      return {
        sub: decoded.sub,
        role: decoded.role as UserRole,
        name: typeof decoded.name === 'string' ? decoded.name : undefined,
        iat: decoded.iat,
        exp: decoded.exp,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
    }
  }

  public isActorEnabled(actorId: string, role: UserRole): boolean {
    if (role === 'admin') {
      const row = this.db.db
        .prepare(`SELECT enabled FROM users WHERE id = ? AND role = 'admin'`)
        .get(actorId) as { enabled: number } | undefined;
      return row ? row.enabled === 1 : true;
    }
    const table = role === 'customer' ? 'customers' : role === 'restaurant' ? 'restaurants' : 'riders';
    const row = this.db.db
      .prepare(
        `SELECT u.enabled AS user_enabled
         FROM ${table} a
         JOIN users u ON u.id = a.user_id
         WHERE a.id = ?`
      )
      .get(actorId) as { user_enabled: number } | undefined;
    return row?.user_enabled === 1;
  }

  public registerActor(params: {
    role: 'customer' | 'restaurant' | 'rider';
    name: string;
    email?: string;
    password?: string;
    lat?: number;
    lng?: number;
    capacity?: number;
  }): { id: string; role: UserRole; name: string; token: string } {
    const now = Date.now();
    const userId = generateId('usr');
    const actorPrefix = params.role === 'customer' ? 'cust' : params.role === 'restaurant' ? 'rest' : 'rid';
    const actorId = generateId(actorPrefix);
    const passwordHash = params.password ? this.hashPassword(params.password) : null;
    const lat = params.lat ?? 12.9716;
    const lng = params.lng ?? 77.5946;
    const capacity = params.capacity ?? 2;

    try {
      this.db.withTransaction(() => {
        this.db.db
          .prepare(
            'INSERT INTO users (id, role, name, email, password_hash, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
          )
          .run(userId, params.role, params.name, params.email ?? null, passwordHash, now);

        if (params.role === 'customer') {
          this.db.db
            .prepare(
              'INSERT INTO customers (id, user_id, default_lat, default_lng, created_at) VALUES (?, ?, ?, ?, ?)'
            )
            .run(actorId, userId, lat, lng, now);
        } else if (params.role === 'restaurant') {
          this.db.db
            .prepare(
              'INSERT INTO restaurants (id, user_id, name, lat, lng, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
            )
            .run(actorId, userId, params.name, lat, lng, now);
        } else {
          this.db.db
            .prepare(
              'INSERT INTO riders (id, user_id, name, capacity, active_orders_count, online, enabled, lat, lng, last_seen_at, created_at) VALUES (?, ?, ?, ?, 0, 1, 1, ?, ?, ?, ?)'
            )
            .run(actorId, userId, params.name, capacity, lat, lng, now, now);
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('UNIQUE constraint failed')) {
        throw new AppError(409, 'BAD_REQUEST', 'An account with that email already exists');
      }
      throw err;
    }

    if (params.role === 'rider') {
      void this.locationStore.update(actorId, { lat, lng });
    }

    const token = this.signToken({ sub: actorId, role: params.role, name: params.name });
    return { id: actorId, role: params.role, name: params.name, token };
  }

  public login(email: string, password: string): { id: string; role: UserRole; name: string; token: string } {
    const user = this.db.db
      .prepare('SELECT id, role, name, password_hash, enabled FROM users WHERE email = ?')
      .get(email) as
      | { id: string; role: UserRole; name: string; password_hash: string | null; enabled: number }
      | undefined;

    if (!user || user.enabled !== 1 || !user.password_hash || !this.verifyPassword(password, user.password_hash)) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password');
    }

    let actorId = user.id;
    if (user.role !== 'admin') {
      const table = user.role === 'customer' ? 'customers' : user.role === 'restaurant' ? 'restaurants' : 'riders';
      const actor = this.db.db
        .prepare(`SELECT id FROM ${table} WHERE user_id = ?`)
        .get(user.id) as { id: string } | undefined;
      if (!actor) {
        throw new AppError(401, 'UNAUTHORIZED', 'Actor profile missing');
      }
      actorId = actor.id;
    }

    const token = this.signToken({ sub: actorId, role: user.role, name: user.name });
    return { id: actorId, role: user.role, name: user.name, token };
  }

  public async provisionEvalActors(params: {
    riders: number;
    restaurants: number;
    customers: number;
    near: LatLng;
    riderCapacity: number;
  }): Promise<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }> {
    const now = Date.now();
    const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurantsOut: Array<{ id: string; token: string }> = [];
    const customersOut: Array<{ id: string; token: string }> = [];
    const ridersToSeed: Array<{ id: string; lat: number; lng: number }> = [];

    this.db.withTransaction(() => {
      const insertUser = this.db.db.prepare(
        'INSERT INTO users (id, role, name, enabled, created_at) VALUES (?, ?, ?, 1, ?)'
      );
      const insertRider = this.db.db.prepare(
        'INSERT INTO riders (id, user_id, name, capacity, active_orders_count, online, enabled, lat, lng, last_seen_at, created_at) VALUES (?, ?, ?, ?, 0, 1, 1, ?, ?, ?, ?)'
      );
      const insertRest = this.db.db.prepare(
        'INSERT INTO restaurants (id, user_id, name, lat, lng, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
      );
      const insertCust = this.db.db.prepare(
        'INSERT INTO customers (id, user_id, default_lat, default_lng, created_at) VALUES (?, ?, ?, ?, ?)'
      );

      for (let i = 0; i < params.riders; i++) {
        const userId = generateId('usr');
        const riderId = generateId('rid');
        const name = `Eval Rider ${i + 1}`;
        const pos = jitterNear(params.near, 700);
        insertUser.run(userId, 'rider', name, now);
        insertRider.run(riderId, userId, name, params.riderCapacity, pos.lat, pos.lng, now, now);
        ridersToSeed.push({ id: riderId, lat: pos.lat, lng: pos.lng });
        ridersOut.push({
          id: riderId,
          token: this.signToken({ sub: riderId, role: 'rider', name }),
          capacity: params.riderCapacity,
        });
      }

      for (let i = 0; i < params.restaurants; i++) {
        const userId = generateId('usr');
        const restId = generateId('rest');
        const name = `Eval Restaurant ${i + 1}`;
        const pos = jitterNear(params.near, 600);
        insertUser.run(userId, 'restaurant', name, now);
        insertRest.run(restId, userId, name, pos.lat, pos.lng, now);
        restaurantsOut.push({
          id: restId,
          token: this.signToken({ sub: restId, role: 'restaurant', name }),
        });
      }

      for (let i = 0; i < params.customers; i++) {
        const userId = generateId('usr');
        const custId = generateId('cust');
        const name = `Eval Customer ${i + 1}`;
        const pos = jitterNear(params.near, 900);
        insertUser.run(userId, 'customer', name, now);
        insertCust.run(custId, userId, pos.lat, pos.lng, now);
        customersOut.push({
          id: custId,
          token: this.signToken({ sub: custId, role: 'customer', name }),
        });
      }
    });

    // Seed location store outside DB transaction lock
    for (const r of ridersToSeed) {
      await this.locationStore.update(r.id, { lat: r.lat, lng: r.lng });
    }

    return {
      riders: ridersOut,
      restaurants: restaurantsOut,
      customers: customersOut,
    };
  }

  public requireAuth = (req: Request, _res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      next(new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authorization header'));
      return;
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      next(new AppError(401, 'UNAUTHORIZED', 'Empty Bearer token'));
      return;
    }
    try {
      const claims = this.verifyToken(token);
      if (!this.isActorEnabled(claims.sub, claims.role)) {
        next(new AppError(401, 'UNAUTHORIZED', 'Account is disabled or not found'));
        return;
      }
      req.user = claims;
      next();
    } catch (err) {
      next(err);
    }
  };

  public requireRole = (...roles: UserRole[]) => {
    return (req: Request, _res: Response, next: NextFunction): void => {
      if (!req.user) {
        next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
        return;
      }
      if (!roles.includes(req.user.role)) {
        next(new AppError(403, 'FORBIDDEN', `Role '${req.user.role}' is not permitted for this action`));
        return;
      }
      next();
    };
  };

  private hashPassword(password: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 32).toString('hex');
    return `${salt}:${derived}`;
  }

  private verifyPassword(password: string, stored: string): boolean {
    const [salt, hash] = stored.split(':');
    if (!salt || !hash) return false;
    const derived = crypto.scryptSync(password, salt, 32);
    const hashBuf = Buffer.from(hash, 'hex');
    return derived.length === hashBuf.length && crypto.timingSafeEqual(derived, hashBuf);
  }
}
