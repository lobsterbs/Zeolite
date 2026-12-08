import { DIAG } from "./diag";



export type DeliveryState = "definitely-not-delivered" | "delivered-response" | "delivery-unknown";
export type DeliveryTransport = "wisp" | "wisp-route" | "relay";

const provenance = new WeakMap<object, Exclude<DeliveryState, "delivered-response">>();

export type DeliveryOutcome =
  | { state: "definitely-not-delivered"; transport: DeliveryTransport; cause: unknown }
  | { state: "delivered-response"; transport: DeliveryTransport; response: Response }
  | { state: "delivery-unknown"; transport: DeliveryTransport; cause: unknown };


export class TransportDeliveryError extends Error {
  override name = "TransportDeliveryError";
  readonly cause: unknown;

  constructor(
    readonly deliveryState: Exclude<DeliveryState, "delivered-response">,
    readonly transport: DeliveryTransport,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
    provenance.set(this, deliveryState);
  }
}


export function afterDispatchError(
  transport: DeliveryTransport,
  err: unknown,
): TransportDeliveryError {
  if (err instanceof TransportDeliveryError && deliveryStateOf(err) === "delivery-unknown" && err.transport === transport) return err;
  return new TransportDeliveryError("delivery-unknown", transport, err);
}


export function deliveredResponse(
  transport: DeliveryTransport,
  response: Response,
): DeliveryOutcome {
  return { state: "delivered-response", transport, response };
}


export function beforeDispatchFailure(
  transport: DeliveryTransport,
  cause: unknown,
): TransportDeliveryError {
  return new TransportDeliveryError("definitely-not-delivered", transport, cause);
}

export function deliveryStateOf(err: unknown): Exclude<DeliveryState, "delivered-response"> {
  return err !== null && (typeof err === "object" || typeof err === "function")
    ? provenance.get(err) ?? "delivery-unknown" : "delivery-unknown";
}


export function deliveryAllowsReplay(
  state: DeliveryState,
  idempotent: boolean,
): boolean {
  if (state === "delivered-response") return false;
  return state === "definitely-not-delivered" || idempotent;
}


export type DeliveryResult = DeliveryOutcome;
export const deliveryState = deliveryStateOf;

function reportDelivery(state: DeliveryState, transport: DeliveryTransport, traceId?: string): void {
  DIAG.emit({ traceId, requestId: traceId, category: "TRANSPORT", severity: "info",
    stage: state === "delivered-response" ? "UPSTREAM_RESPONSE" : "UPSTREAM_REQUEST",
    deliveryState: state, deliveryTransport: transport,
    message: "request delivery: " + state + "; transport=" + transport });
}

export function deliveryFailure(transport: DeliveryTransport, cause: unknown,
  state: "definitely-not-delivered" | "delivery-unknown", traceId?: string): DeliveryResult {
  
  
  const error = cause instanceof Error && cause.name === "AbortError" ? cause :
    state === "delivery-unknown" ? afterDispatchError(transport, cause) : beforeDispatchFailure(transport, cause);
  reportDelivery(state, transport, traceId);
  return { state, transport, cause: error };
}

export function deliverySuccess(transport: DeliveryTransport, response: Response, traceId?: string): DeliveryResult {
  reportDelivery("delivered-response", transport, traceId);
  return deliveredResponse(transport, response);
}


export async function attemptDelivery(transport: DeliveryTransport, send: () => Promise<Response>, traceId?: string): Promise<DeliveryResult> {
  try { return deliverySuccess(transport, await send(), traceId); }
  catch (cause) { return deliveryFailure(transport, cause, "delivery-unknown", traceId); }
}

export function deliveryResponse(result: DeliveryResult): Response {
  if (result.state === "delivered-response") return result.response;
  throw result.cause;
}


export async function prepareDelivery(transport: DeliveryTransport, ready: () => Promise<void>, traceId?: string): Promise<void> {
  try { await ready(); }
  catch (cause) { deliveryResponse(deliveryFailure(transport, cause, "definitely-not-delivered", traceId)); }
}
