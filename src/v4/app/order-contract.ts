import type { OpenAiFailureCode } from "../providers/openai-failure";

export interface DesktopOrder {
  requestId: string;
  provider: string;
  accountId: string;
  accountLabel: string;
  model: string;
  task: string;
  billingScope: string;
  boundMicrosUsd: number;
  state: string;
  failureCode?: OpenAiFailureCode;
  responseId: string | null;
  paid: boolean;
  reviewedAt: number | null;
  canReview: boolean;
  canQuery: boolean;
  note: string;
}

interface Owner { projectId: string; revision: number; instanceKey: string }
export type OrderRequest = Owner & (
  | { kind: "listOrders" }
  | { kind: "reviewPaidOrder"; requestId: string; responseId: string }
  | { kind: "queryVideoOrder"; requestId: string; responseId: string }
);
export interface OrderResponse extends Owner {
  kind: "orderList";
  orders: DesktopOrder[];
  message?: string;
}
