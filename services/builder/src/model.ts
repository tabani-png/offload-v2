// ModelPort: the builder's view of W1-F's model router (ADR 0021), the only egress for product model calls. The router
// masks, budgets and logs; the builder names a route and gets text. Tests use a fake; never a real model.
export type ModelRoute = "check_write" | "judge_100x";
export interface ModelRequest {
  route: ModelRoute;
  system: string;
  prompt: string;
  max_tokens: number;
  /** The most this call may cost; the router refuses or cuts a call that would cost more. */
  max_usd4?: number;
}
export interface ModelPort {
  /** `usd4`: what the call cost, as the router settled it. A caller that needs it treats a missing cost as its whole cap. */
  complete(r: ModelRequest): Promise<{ text: string; model: string; usd4?: number }>;
}
