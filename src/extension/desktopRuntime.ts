import type { Change, Settings, Conversation, ProjectValidation, Snapshot } from "./types";
import type { CodexAppEvent, CodexStatus, JsonRpcId } from "./codexProtocol";

export type DesktopGitHubResult<T = unknown> = {
  data?: T;
  error?: { message: string; status?: number; detail?: string };
};
export type StockImageCandidate = {
  id: string;
  title: string;
  creator: string;
  license: string;
  licenseVersion: string;
  licenseUrl: string;
  url: string;
  thumbnail: string;
  sourceUrl: string;
  attribution: string;
  width: number;
  height: number;
};
export type StockVideoCandidate = {
  id: string;
  title: string;
  creator: string;
  license: string;
  licenseUrl: string;
  url: string;
  sourceUrl: string;
  mimeType: string;
  width: number;
  height: number;
  duration: number;
  size: number;
};
export type { ProjectValidation } from "./types";
export type DesktopBridge = {
  getAppVersion(): Promise<string>;
  loadAssistantState(): Promise<{ settings: Settings; conversations: Conversation[] }>;
  saveAssistantState(state: {
    settings: Settings;
    conversations: Conversation[];
  }): Promise<boolean>;
  githubStatus(): Promise<{ login: string; name: string; avatar: string } | null>;
  connectGitHub(): Promise<{ login: string; name: string; avatar: string }>;
  onDeviceCode(callback: (value: { code: string; url: string }) => void): () => void;
  disconnectGitHub(): Promise<boolean>;
  createRepository(details: {
    name: string;
    description?: string;
    private?: boolean;
    starter?: boolean;
  }): Promise<{ full_name: string; default_branch: string }>;
  githubRequest<T = unknown>(
    path: string,
    method?: string,
    body?: unknown,
  ): Promise<DesktopGitHubResult<T>>;
  selectRepository(repository: { full_name: string; default_branch: string }): Promise<{
    full_name: string;
    default_branch: string;
    prepared: boolean;
    previewReady: boolean;
    dependencyError?: string;
  }>;
  readWorkingFiles(input: { repo: string; paths: string[] }): Promise<Snapshot[]>;
  saveWorkingChanges(input: {
    repo: string;
    branch: string;
    base: string;
    changes: Change[];
  }): Promise<boolean>;
  restoreWorkingChanges(input: { repo: string; changes: Change[] }): Promise<boolean>;
  getWorkspaceLocation(): Promise<{ root: string; defaultRoot: string; customized: boolean }>;
  openWorkspaceFolder(repo: string): Promise<boolean>;
  chooseWorkspaceLocation(): Promise<{ root: string; canceled: boolean }>;
  openRouterLogin(): Promise<{ key: string; userId?: string }>;
  connectIntegration(id: "supabase" | "mercadopago" | "resend"): Promise<{
    connected: boolean;
    tools: { name: string; description: string; inputSchema: unknown }[];
    needsReconnect?: boolean;
  }>;
  integrationStatus(id: "supabase" | "mercadopago" | "resend"): Promise<{
    connected: boolean;
    tools: { name: string; description: string; inputSchema: unknown }[];
    needsReconnect?: boolean;
  }>;
  codexStatus(input?: { accountId?: string }): Promise<CodexStatus>;
  codexInstall(): Promise<{ binary: string }>;
  codexLogin(input?: {
    accountId?: string;
  }): Promise<{ accountId: string; account: NonNullable<CodexStatus["account"]> }>;
  codexStartThread(input: {
    repo: string;
    branch: string;
    model: string;
    accountId?: string;
    readOnly?: boolean;
  }): Promise<{ threadId: string; cwd: string; model: string }>;
  codexSendPrompt(input: {
    threadId: string;
    prompt: string;
    accountId?: string;
  }): Promise<unknown>;
  codexRunChat(input: {
    repo: string;
    branch: string;
    model: string;
    accountId?: string;
    threadId?: string;
    prompt: string;
  }): Promise<{
    threadId: string;
    text: string;
    turn: Record<string, unknown>;
    model: string;
    accountId: string;
  }>;
  codexRespondApproval(input: {
    requestId: JsonRpcId;
    decision: "accept" | "decline" | "cancel";
    accountId?: string;
  }): Promise<boolean>;
  onCodexEvent(callback: (value: CodexAppEvent) => void): () => void;
  disconnectIntegration(id: "supabase" | "mercadopago" | "resend"): Promise<boolean>;
  callIntegrationTool(
    integration: "supabase" | "mercadopago" | "resend",
    name: string,
    args: Record<string, unknown>,
  ): Promise<string>;
  providerRequest(input: {
    id: string;
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  searchStockImages(query: string): Promise<StockImageCandidate[]>;
  downloadStockImage(url: string): Promise<{ base64: string; mimeType: string }>;
  searchStockVideos(query: string): Promise<StockVideoCandidate[]>;
  downloadStockVideo(url: string): Promise<{ base64: string; mimeType: string }>;
  cancelProviderRequest(id: string): void;
  startPreview(input: {
    repo: string;
    branch: string;
    base: string;
    changes: Change[];
  }): Promise<{ message: string }>;
  updatePreview(input: {
    repo: string;
    branch: string;
    base: string;
    changes: Change[];
  }): Promise<{ message: string }>;
  setPreviewSelectionMode(enabled: boolean): Promise<boolean>;
  verifyProjectChanges(input: {
    repo: string;
    branch: string;
    base: string;
    changes: Change[];
  }): Promise<ProjectValidation>;
  stopPreview(): Promise<boolean>;
  openPreview(): Promise<boolean>;
  onPreviewStatus(callback: (value: { state: string; message: string }) => void): () => void;
  onPreviewOutput(callback: (text: string) => void): () => void;
  onPreviewUrl(callback: (url: string) => void): () => void;
  onPreviewReload(callback: () => void): () => void;
  onVerificationStatus(callback: (value: { message: string }) => void): () => void;
};

declare global {
  interface Window {
    desktopApp?: DesktopBridge;
  }
}

export function inDesktop(): boolean {
  return typeof window !== "undefined" && Boolean(window.desktopApp);
}
export function assistantRuntimeAvailable(): boolean {
  return inDesktop() || (typeof chrome !== "undefined" && Boolean(chrome.runtime?.id));
}
