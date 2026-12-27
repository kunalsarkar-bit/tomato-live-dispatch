export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';

export type DelayReasonCode =
  | 'NO_DELAY'
  | 'AWAITING_PAYMENT'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_AVAILABLE_RIDERS'
  | 'RIDER_OFFER_TIMEOUT'
  | 'RIDER_OFFLINE_OR_STALLED'
  | 'TRAFFIC_OR_TRANSIT_DELAY'
  | 'ORDER_CANCELLED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  item_id?: string;
  name: string;
  quantity: number;
  price: number;
}

export interface AuthUser {
  sub: string;
  role: UserRole;
  name?: string;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  accepted_by_payment: number;
  items_json: string;
  total: number;
  paid_amount: number | null;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  eta_seconds: number | null;
  surge_multiplier: number;
  batch_id: string | null;
  placed_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface OrderDTO {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  total: number;
  pickup_location: LatLng;
  delivery_location: LatLng;
  rider_location: (LatLng & { updated_at: number }) | null;
  eta_seconds: number | null;
  eta_at: string | null;
  surge_multiplier: number;
  batch_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface RiderRecord {
  id: string;
  name: string;
  capacity: number;
  active_orders_count: number;
  online: number;
  enabled: number;
  lat: number | null;
  lng: number | null;
  speed_mps: number | null;
  heading: number | null;
  last_seen_at: number | null;
}

export interface OfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_meters: number;
  batch_id: string | null;
  expires_at: number;
  created_at: number;
  responded_at: number | null;
}
