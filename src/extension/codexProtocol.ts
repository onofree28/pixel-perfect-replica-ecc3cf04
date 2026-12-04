/** Codex App Server uses JSON-RPC 2 messages delimited by newlines on stdio. */
export type JsonRpcId = string | number;

export interface JsonRpcRequest<TParams = Record<string, unknown>> {
  id: JsonRpcId;
  method: string;
  params?: TParams;
}

export interface JsonRpcNotification<TParams = Record<string, unknown>> {
  method: string;
  params?: TParams;
}

export interface JsonRpcResponse<TResult = unknown> {
  id: JsonRpcId;
  result?: TResult;
  error?: { code: number; message: string; data?: unknown };
}

export interface CodexApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string;
  command?: string;
  cwd?: string;
  changes?: unknown[];
}

export interface CodexApprovalRequest extends JsonRpcRequest<CodexApprovalParams> {
  method: "item/commandExecution/requestApproval" | "item/fileChange/requestApproval";
}

export interface CodexAppEvent extends JsonRpcNotification {
  requestId?: JsonRpcId;
  accountId?: string;
}

export interface CodexAccount {
  type?: "chatgpt" | "apiKey" | string;
  email?: string;
  planType?: string;
}

export interface CodexRateLimit {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: number;
}

export interface CodexStatus {
  account: CodexAccount | null;
  rateLimits: Record<string, CodexRateLimit> | null;
  models: { id: string; displayName?: string; isDefault?: boolean }[];
  modelError?: string;
  defaultModel: string;
  profileId?: string;
}
