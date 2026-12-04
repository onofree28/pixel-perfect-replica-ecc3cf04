const { app, BrowserWindow, ipcMain, safeStorage, shell, dialog } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const http = require("node:http");
const { CodexAppServer, DEFAULT_MODEL } = require("./codex-app-server.cjs");

const GITHUB_CLIENT_ID = "Ov23liFoS2c1TYWqEGv9";
const GITHUB_API = "https://api.github.com";
const MAX_FILES = 3000;
const MAX_REPO_BYTES = 200 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const previewBase = process.env.LOCALAPPDATA || app.getPath("userData");
const PREVIEW_WORKSPACES = path.join(
  previewBase.includes("~")
    ? path.join(
        process.env.SystemDrive || "C:",
        "Users",
        "Public",
        "Documents",
        "Lovable Chat Assistant",
      )
    : path.join(previewBase, "Lovable Chat Assistant"),
  "preview-workspaces",
);
const DEFAULT_PROJECTS_ROOT = path.join(
  app.getPath("documents"),
  "Lovable Chat Assistant",
  "projects",
);
let projectsRoot = DEFAULT_PROJECTS_ROOT;
let window;
let previewWindow;
let projectProcess;
let staticPreviewServer;
let selectedRepo;
let loginAbort;
let localUrl = "";
let clonePath = "";
let preparedWorkspace;
let repositoryPreparation;
let ghToken = "";
let previewRunId = 0;
let previewUpdateQueue = Promise.resolve();
const providerRequests = new Map();
let integrationAuthServer;
let integrationAuthState;
let integrationAuthResolve;
let integrationAuthReject;
const codexServers = new Map();
const MCP_INTEGRATIONS = {
  supabase: { endpoint: "https://mcp.supabase.com/mcp", name: "Supabase" },
  mercadopago: { endpoint: "https://mcp.mercadopago.com/mcp", name: "Mercado Pago" },
  resend: { endpoint: "https://mcp.resend.com/mcp", name: "Resend" },
};

async function readIntegrationState() {
  const statePath = path.join(app.getPath("userData"), "integrations.enc");
  try {
    if (safeStorage.isEncryptionAvailable())
      return JSON.parse(safeStorage.decryptString(await fs.readFile(statePath)));
  } catch {}
  return {};
}

async function saveIntegrationState(state) {
  if (!safeStorage.isEncryptionAvailable())
    throw new Error("O Windows não disponibilizou armazenamento criptografado para as conexões.");
  const statePath = path.join(app.getPath("userData"), "integrations.enc");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, safeStorage.encryptString(JSON.stringify(state)), { mode: 0o600 });
}

async function connectMcpIntegration(id) {
  const integration = MCP_INTEGRATIONS[id];
  if (!integration) throw new Error("Integração não reconhecida.");
  const { discoverOAuthServerInfo, registerClient, startAuthorization, exchangeAuthorization } =
    await import("@modelcontextprotocol/sdk/client/auth.js");
  const endpoint = integration.endpoint;
  const server = await discoverOAuthServerInfo(endpoint);
  const authorizationServerUrl = server.authorizationServerUrl;
  integrationAuthState = crypto.randomBytes(24).toString("base64url");
  integrationAuthServer = http.createServer((request, response) => {
    const address = new URL(request.url, "http://127.0.0.1");
    if (
      address.pathname !== "/oauth/callback" ||
      address.searchParams.get("state") !== integrationAuthState
    ) {
      response.writeHead(400).end("Autorização inválida. Volte ao aplicativo.");
      return;
    }
    const error = address.searchParams.get("error");
    const code = address.searchParams.get("code");
    if (error || !code) {
      response
        .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
        .end("Autorização cancelada. Volte ao aplicativo.");
      integrationAuthReject?.(new Error(`Conexão com ${integration.name} cancelada.`));
      return;
    }
    response
      .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      .end(
        `<!doctype html><meta charset="utf-8"><title>${integration.name} conectado</title><body style="font:16px system-ui;background:#0b0d10;color:#eaf2ec;padding:48px"><h2 style="color:#58d17b">${integration.name} conectado</h2><p>Você já pode fechar esta aba e voltar ao Lovable Chat Assistant.</p></body>`,
      );
    integrationAuthResolve?.({ code, state: address.searchParams.get("state") });
  });
  await new Promise((resolve, reject) => {
    integrationAuthServer.once("error", reject);
    integrationAuthServer.listen(0, "127.0.0.1", resolve);
  });
  const port = integrationAuthServer.address().port;
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  const clientMetadata = {
    client_name: `Lovable Chat Assistant Desktop · ${integration.name}`,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  let timeout;
  try {
    const clientInformation = await registerClient(authorizationServerUrl, {
      metadata: server.authorizationServerMetadata,
      clientMetadata,
    });
    const { authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
      metadata: server.authorizationServerMetadata,
      clientInformation,
      redirectUrl: redirectUri,
      state: integrationAuthState,
      resource: server.resourceMetadata?.resource,
    });
    const callback = new Promise((resolve, reject) => {
      integrationAuthResolve = resolve;
      integrationAuthReject = reject;
      timeout = setTimeout(
        () => reject(new Error("A autorização do Supabase expirou. Tente novamente.")),
        5 * 60 * 1000,
      );
    });
    await shell.openExternal(authorizationUrl.toString());
    const result = await callback;
    if (result.state !== integrationAuthState)
      throw new Error("A confirmação do Supabase não corresponde a esta sessão.");
    const tokens = await exchangeAuthorization(authorizationServerUrl, {
      metadata: server.authorizationServerMetadata,
      clientInformation,
      authorizationCode: result.code,
      codeVerifier,
      redirectUri,
      resource: server.resourceMetadata?.resource,
    });
    const existing = await readIntegrationState();
    existing[id] = {
      endpoint,
      authorizationServerUrl: String(authorizationServerUrl),
      authorizationServerMetadata: server.authorizationServerMetadata,
      resource: server.resourceMetadata?.resource,
      clientInformation,
      tokens: {
        ...tokens,
        expires_at: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
      },
      connectedAt: Date.now(),
    };
    await saveIntegrationState(existing);
    return await listMcpTools(id);
  } finally {
    clearTimeout(timeout);
    integrationAuthServer?.close();
    integrationAuthServer = undefined;
    integrationAuthState = undefined;
    integrationAuthResolve = undefined;
    integrationAuthReject = undefined;
  }
}

async function getMcpAccessToken(id) {
  const state = await readIntegrationState();
  const connection = state[id];
  if (!connection?.tokens?.access_token)
    throw new Error(
      `Conecte ${MCP_INTEGRATIONS[id].name} nas configurações antes de usar as ferramentas.`,
    );
  if (connection.tokens.expires_at && connection.tokens.expires_at < Date.now() + 60_000) {
    if (!connection.tokens.refresh_token || !connection.authorizationServerMetadata)
      throw new Error(
        `A autorização de ${MCP_INTEGRATIONS[id].name} expirou. Reconecte a conta nas configurações.`,
      );
    const { refreshAuthorization } = await import("@modelcontextprotocol/sdk/client/auth.js");
    const tokens = await refreshAuthorization(connection.authorizationServerUrl, {
      metadata: connection.authorizationServerMetadata,
      clientInformation: connection.clientInformation,
      refreshToken: connection.tokens.refresh_token,
      resource: connection.resource,
    });
    connection.tokens = {
      ...tokens,
      expires_at: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
    };
    state[id] = connection;
    await saveIntegrationState(state);
  }
  return connection.tokens.access_token;
}

async function listMcpTools(id) {
  if (!MCP_INTEGRATIONS[id]) throw new Error("Integração não reconhecida.");
  let accessToken;
  try {
    accessToken = await getMcpAccessToken(id);
  } catch (error) {
    if (/conecte .* nas configurações/i.test(error.message)) return { connected: false, tools: [] };
    return { connected: true, tools: [], needsReconnect: true };
  }
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "lovable-chat-assistant-desktop", version: app.getVersion() });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_INTEGRATIONS[id].endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  try {
    await client.connect(transport);
    const result = await client.listTools();
    return {
      connected: true,
      tools: result.tools.map((tool) => ({
        name: tool.name,
        description: String(tool.description || "").slice(0, 500),
        inputSchema: tool.inputSchema,
      })),
    };
  } catch (error) {
    if (error?.code === 401 || /unauthorized|401/i.test(String(error?.message)))
      return { connected: true, tools: [], needsReconnect: true };
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}

async function callMcpTool(id, name, args) {
  if (!MCP_INTEGRATIONS[id]) throw new Error("Integração não reconhecida.");
  if (!/^[a-z0-9_-]{1,100}$/i.test(String(name || ""))) throw new Error("Ferramenta inválida.");
  if (/(secret|password|token|service_role|credential)/i.test(name))
    throw new Error(
      "Essa ferramenta pode revelar credenciais e foi bloqueada para proteger sua conta.",
    );
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Buffer.byteLength(JSON.stringify(args)) > 50000
  )
    throw new Error("Parâmetros da ferramenta inválidos ou grandes demais.");
  const accessToken = await getMcpAccessToken(id);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "lovable-chat-assistant-desktop", version: app.getVersion() });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_INTEGRATIONS[id].endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  try {
    await client.connect(transport);
    const available = await client.listTools();
    if (
      !available.tools.some((tool) => tool.name === name) ||
      /(secret|password|token|service_role|credential)/i.test(name)
    )
      throw new Error("Essa ferramenta não está disponível para uso seguro pelo chat.");
    const result = await client.callTool({ name, arguments: args });
    const scrub = (value) => {
      if (Array.isArray(value)) return value.map(scrub);
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            /(secret|password|token|service_role|credential|private.?key)/i.test(key)
              ? "[REDACTED]"
              : scrub(item),
          ]),
        );
      if (typeof value === "string")
        return value.replace(
          /\b(?:sb_secret_[A-Za-z0-9_-]+|sk_(?:live|test)_[A-Za-z0-9]+)\b/g,
          "[REDACTED]",
        );
      return value;
    };
    const output = JSON.stringify(scrub(result));
    if (Buffer.byteLength(output) > 100000)
      throw new Error("A resposta da ferramenta excedeu o limite de segurança.");
    return output;
  } finally {
    await client.close().catch(() => {});
  }
}

ipcMain.handle("integration:connect", async (_event, id) =>
  connectMcpIntegration(String(id || "")),
);
ipcMain.handle("integration:status", async (_event, id) => listMcpTools(String(id || "")));
ipcMain.handle("integration:disconnect", async (_event, id) => {
  const key = String(id || "");
  if (!MCP_INTEGRATIONS[key]) throw new Error("Integração não reconhecida.");
  const state = await readIntegrationState();
  delete state[key];
  await saveIntegrationState(state);
  return true;
});
ipcMain.handle("integration:call", async (_event, input) =>
  callMcpTool(String(input?.integration || ""), input?.name, input?.arguments),
);

function getCodexServer(profileId = "default") {
  const id = String(profileId || "default");
  if (id !== "default" && !/^[0-9a-f-]{36}$/i.test(id))
    throw new Error("Perfil de conta Codex inválido.");
  if (codexServers.has(id)) return codexServers.get(id);
  const codexHome =
    id === "default" ? undefined : path.join(app.getPath("userData"), "codex-accounts", id);
  const server = new CodexAppServer({
    emit: (value) => send("codex:event", { ...value, accountId: id }),
    version: app.getVersion(),
    codexHome,
    openExternal: async (value) => {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("O endereço de login do ChatGPT não é seguro.");
      const error = await shell.openExternal(url.href);
      if (error) throw new Error(`Não foi possível abrir o login do ChatGPT: ${error}`);
    },
    getProjectPath: async (repo, branch) => {
      if (!branch || branch.includes("\0"))
        throw new Error("Selecione uma branch válida para preparar o projeto local.");
      const root = projectWorkspacePath(String(repo || ""));
      let metadata = await readWorkspaceMetadata(root);
      if (metadata.repo !== repo || metadata.branch !== branch) {
        let entries = [];
        try {
          entries = await fs.readdir(root);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        if (entries.length) {
          throw new Error(
            "A pasta deste projeto contém arquivos sem confirmação de repositório/branch. Reconecte o GitHub para atualizar com segurança; seus arquivos locais foram preservados.",
          );
        }
        await prepareRepository(repo, branch);
        metadata = await readWorkspaceMetadata(root);
      }
      if (metadata.repo !== repo || metadata.branch !== branch)
        throw new Error(
          "Não foi possível confirmar a pasta local deste repositório. Reconecte o projeto e tente novamente.",
        );
      return root;
    },
  });
  codexServers.set(id, server);
  return server;
}
async function ensureCodexServer(profileId = "default") {
  const server = getCodexServer(profileId);
  try {
    await server.start();
  } catch (error) {
    if (process.platform !== "win32" || !/Codex CLI não encontrado/i.test(error?.message || ""))
      throw error;
    await server.install();
  }
  return server;
}
ipcMain.handle("codex:install", async () => getCodexServer("default").install());
ipcMain.handle("codex:status", async (_event, input) => {
  const profileId = String(input?.accountId || "default");
  const server = await ensureCodexServer(profileId);
  const [account, limits, models] = await Promise.allSettled([
    server.account(),
    server.rateLimits(),
    server.request("model/list", { includeHidden: false }),
  ]);
  return {
    account: account.status === "fulfilled" ? (account.value?.account ?? null) : null,
    rateLimits: limits.status === "fulfilled" ? (limits.value?.rateLimits ?? null) : null,
    models:
      models.status === "fulfilled"
        ? (models.value?.data ?? [])
            .map((model) => ({
              id: model.id,
              displayName: model.displayName,
              isDefault: model.isDefault,
            }))
            .filter((model) => model.id)
        : [],
    modelError: models.status === "rejected" ? models.reason?.message : undefined,
    defaultModel: DEFAULT_MODEL,
    profileId,
  };
});
ipcMain.handle("codex:login", async (_event, input) => {
  const profileId = String(input?.accountId || crypto.randomUUID());
  const server = await ensureCodexServer(profileId);
  await server.login();
  const status = await server.account();
  if (!status?.account || !["chatgpt", "apiKey"].includes(status.account.type))
    throw new Error("O login terminou, mas nenhuma conta Codex foi confirmada.");
  return { accountId: profileId, account: status.account };
});
ipcMain.handle("codex:thread:start", async (_event, input) =>
  (await ensureCodexServer(String(input?.accountId || "default"))).startThread({
    repo: String(input?.repo || ""),
    branch: String(input?.branch || ""),
    model: String(input?.model || DEFAULT_MODEL),
    readOnly: input?.readOnly === true,
  }),
);
ipcMain.handle("codex:turn:start", async (_event, input) =>
  (await ensureCodexServer(String(input?.accountId || "default"))).sendPrompt({
    threadId: String(input?.threadId || ""),
    prompt: String(input?.prompt || ""),
  }),
);
ipcMain.handle("codex:chat:run", async (_event, input) => {
  const profileId = String(input?.accountId || "default");
  const server = await ensureCodexServer(profileId);
  let account = await server.account();
  if (!account?.account || !["chatgpt", "apiKey"].includes(account.account.type)) {
    await server.login();
    account = await server.account();
  }
  if (!account?.account || !["chatgpt", "apiKey"].includes(account.account.type))
    throw new Error("Conecte uma conta ChatGPT no navegador para usar o Codex no chat.");
  const repo = String(input?.repo || "");
  const branch = String(input?.branch || "");
  const model = String(input?.model || DEFAULT_MODEL);
  const threadId = String(input?.threadId || "");
  let activeThreadId = threadId;
  if (activeThreadId) {
    try {
      const cwd = await server.getProjectPath(repo, branch);
      const resumed = await server.request("thread/resume", {
        threadId: activeThreadId,
        model,
        cwd,
        approvalPolicy: "never",
        sandbox: "read-only",
      });
      activeThreadId = resumed?.thread?.id || activeThreadId;
    } catch (error) {
      if (!/thread not found|thread .*not found|method not found/i.test(error?.message || ""))
        throw error;
      send("codex:event", {
        method: "codex/threadRecovered",
        accountId: profileId,
        params: {
          previousThreadId: threadId,
          message:
            "A conversa Codex anterior não estava mais disponível; iniciando uma sessão nova com o histórico do chat.",
        },
      });
      activeThreadId = "";
    }
  }
  if (!activeThreadId) {
    const thread = await server.startThread({ repo, branch, model, readOnly: true });
    activeThreadId = thread.threadId;
  }
  const result = await server.runPrompt({
    threadId: activeThreadId,
    prompt: String(input?.prompt || ""),
  });
  return { ...result, threadId: activeThreadId, model, accountId: profileId };
});
ipcMain.handle("codex:approval:respond", async (_event, input) => {
  const server = codexServers.get(String(input?.accountId || "default"));
  if (!server) throw new Error("Codex App Server não está iniciado.");
  return server.respondApproval(input?.requestId, String(input?.decision || "decline"));
});

function send(channel, value) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, value);
}

async function loadProjectsRoot() {
  try {
    const state = JSON.parse(
      await fs.readFile(path.join(app.getPath("userData"), "project-location.json"), "utf8"),
    );
    if (typeof state.root === "string" && path.isAbsolute(state.root)) projectsRoot = state.root;
  } catch {}
}

function gitBlobSha(content) {
  return crypto
    .createHash("sha1")
    .update(`blob ${content.byteLength}\0`)
    .update(content)
    .digest("hex");
}

async function readWorkspaceMetadata(root) {
  try {
    return JSON.parse(
      await fs.readFile(path.join(root, ".lovable-chat-assistant.workspace.json"), "utf8"),
    );
  } catch {
    return { files: {} };
  }
}

async function writeWorkspaceMetadata(root, metadata) {
  await fs.writeFile(
    path.join(root, ".lovable-chat-assistant.workspace.json"),
    JSON.stringify(metadata, null, 2),
    { mode: 0o600 },
  );
}

function projectWorkspacePath(fullName) {
  const [owner, repo] = fullName.split("/");
  if (!owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo))
    throw new Error("Nome de repositório inválido para a pasta local.");
  const root = path.resolve(projectsRoot, owner, repo);
  if (!root.startsWith(path.resolve(projectsRoot) + path.sep))
    throw new Error("Caminho local do projeto inválido.");
  return root;
}

ipcMain.handle("workspace:location", () => ({
  root: projectsRoot,
  defaultRoot: DEFAULT_PROJECTS_ROOT,
  customized: projectsRoot !== DEFAULT_PROJECTS_ROOT,
}));
ipcMain.handle("workspace:open", async (_event, fullName) => {
  const target = fullName ? projectWorkspacePath(String(fullName)) : projectsRoot;
  await fs.mkdir(target, { recursive: true });
  const error = await shell.openPath(target);
  if (error) throw new Error(`Não foi possível abrir a pasta local: ${error}`);
  return true;
});
ipcMain.handle("workspace:choose-location", async () => {
  const result = await dialog.showOpenDialog(window, {
    title: "Escolher pasta dos projetos",
    defaultPath: projectsRoot,
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return { root: projectsRoot, canceled: true };
  if (projectProcess) await stopProject();
  projectsRoot = path.resolve(result.filePaths[0]);
  await fs.mkdir(projectsRoot, { recursive: true });
  await fs.writeFile(
    path.join(app.getPath("userData"), "project-location.json"),
    JSON.stringify({ root: projectsRoot }, null, 2),
    { mode: 0o600 },
  );
  preparedWorkspace = undefined;
  return { root: projectsRoot, canceled: false };
});

function createWindow() {
  window = new BrowserWindow({
    width: 1120,
    height: 800,
    minWidth: 840,
    minHeight: 640,
    backgroundColor: "#0b0d10",
    title: "Lovable Chat Assistant Desktop",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.argv.includes("--dev")) void window.loadURL("http://127.0.0.1:5174");
  else void window.loadFile(path.join(__dirname, "ui-dist", "index.html"));
  window.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("console-message", (_event, details) => {
    if (details.level >= 2) send("preview:output", `[Console do site] ${details.message}\n`);
  });
  window.webContents.session.webRequest.onCompleted(
    { urls: ["http://*/*", "https://*/*"] },
    (details) => {
      let address;
      try {
        address = new URL(details.url);
      } catch {
        return;
      }
      if (!["127.0.0.1", "localhost"].includes(address.hostname) || details.statusCode < 400)
        return;
      send(
        "preview:output",
        `[Recurso do site] HTTP ${details.statusCode} ${details.resourceType}: ${address.pathname}\n`,
      );
    },
  );
  window.webContents.session.webRequest.onErrorOccurred(
    { urls: ["http://*/*", "https://*/*"] },
    (details) => {
      let address;
      try {
        address = new URL(details.url);
      } catch {
        return;
      }
      if (!["127.0.0.1", "localhost"].includes(address.hostname)) return;
      send(
        "preview:output",
        `[Falha ao carregar] ${details.resourceType}: ${address.pathname} — ${details.error}\n`,
      );
    },
  );
  window.on("closed", () => {
    window = null;
    stopProject();
  });
}

async function readStoredToken() {
  const tokenPath = path.join(app.getPath("userData"), "github-token.enc");
  try {
    if (!safeStorage.isEncryptionAvailable()) return "";
    return safeStorage.decryptString(await fs.readFile(tokenPath));
  } catch {
    return "";
  }
}

async function storeToken(token) {
  if (!safeStorage.isEncryptionAvailable())
    throw new Error("O Windows não disponibilizou armazenamento criptografado para credenciais.");
  const tokenPath = path.join(app.getPath("userData"), "github-token.enc");
  await fs.mkdir(path.dirname(tokenPath), { recursive: true });
  await fs.writeFile(tokenPath, safeStorage.encryptString(token), { mode: 0o600 });
  ghToken = token;
}

async function readAssistantState() {
  const statePath = path.join(app.getPath("userData"), "assistant-state.enc");
  let state = { settings: {}, conversations: [] };
  try {
    if (safeStorage.isEncryptionAvailable())
      state = JSON.parse(safeStorage.decryptString(await fs.readFile(statePath)));
  } catch {}
  state.settings ||= {};
  state.settings.githubToken = ghToken ? "desktop-session" : "";
  return state;
}

async function saveAssistantState(input) {
  if (!safeStorage.isEncryptionAvailable())
    throw new Error("O Windows não disponibilizou armazenamento criptografado.");
  const settings = { ...(input?.settings || {}), githubToken: "" };
  const conversations = Array.isArray(input?.conversations) ? input.conversations : [];
  const data = Buffer.from(JSON.stringify({ settings, conversations }));
  if (data.byteLength > 25 * 1024 * 1024)
    throw new Error("O histórico do assistente excede o limite local de 25 MB.");
  const statePath = path.join(app.getPath("userData"), "assistant-state.enc");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, safeStorage.encryptString(data.toString("utf8")), { mode: 0o600 });
  return true;
}

async function githubRequest(endpoint, options = {}) {
  if (!ghToken) throw new Error("Conecte sua conta GitHub primeiro.");
  const response = await fetch(`${GITHUB_API}${endpoint}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${ghToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const friendly =
      response.status === 401
        ? "A autorização do GitHub expirou. Conecte a conta novamente."
        : response.status === 403
          ? "O GitHub recusou a operação. Verifique as permissões da conta e tente novamente."
          : response.status === 404
            ? "O repositório ou arquivo não foi encontrado."
            : `GitHub respondeu com erro ${response.status}.`;
    const error = new Error(`${friendly} ${data.message || ""}`.trim());
    error.status = response.status;
    error.detail = data.message || "";
    throw error;
  }
  return data;
}

ipcMain.handle("assistant:load", async () => readAssistantState());
ipcMain.handle("app:version", () => app.getVersion());
ipcMain.handle("assistant:save", async (_event, state) => saveAssistantState(state));
ipcMain.handle("github:request", async (_event, input) => {
  const endpoint = String(input?.path || "");
  const method = String(input?.method || "GET").toUpperCase();
  if (
    !/^\/(?:user(?:\/|\?|$)|repos\/|orgs\/[\w.-]+\/repos(?:\/|\?|$))[\w./?=&%+,-]*$/.test(
      endpoint,
    ) ||
    endpoint.includes("..")
  )
    return { error: { message: "Solicitação GitHub bloqueada." } };
  if (!["GET", "POST", "PATCH", "DELETE"].includes(method))
    return { error: { message: "Método GitHub bloqueado." } };
  try {
    const data = await githubRequest(endpoint, {
      method,
      ...(input?.body === undefined ? {} : { body: JSON.stringify(input.body) }),
    });
    return { data };
  } catch (error) {
    return { error: { message: error.message, status: error.status, detail: error.detail } };
  }
});

ipcMain.handle("openrouter:login", async () => {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const callbackUrl = `http://127.0.0.1:${port}/openrouter/callback`;
  const authorizationUrl = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callbackUrl)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`;
  let timer;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("O login OpenRouter expirou. Tente novamente.")),
        5 * 60 * 1000,
      );
      server.on("request", (request, response) => {
        const address = new URL(request.url, callbackUrl);
        if (
          address.pathname !== "/openrouter/callback" ||
          address.searchParams.get("state") !== state
        ) {
          response.writeHead(400).end("Solicitação de login inválida.");
          return;
        }
        const value = address.searchParams.get("code");
        if (!value) {
          response.writeHead(400).end("Autorização cancelada. Volte ao aplicativo.");
          reject(new Error("Login OpenRouter cancelado."));
          return;
        }
        response
          .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          .end(
            '<!doctype html><meta charset="utf-8"><title>Login concluído</title><body style="font:16px system-ui;background:#0b0d10;color:#eaf2ec;padding:48px"><h2 style="color:#58d17b">Conta conectada</h2><p>Você já pode fechar esta aba e voltar ao Lovable Chat Assistant.</p></body>',
          );
        resolve(value);
      });
      shell.openExternal(authorizationUrl).catch(reject);
    });
    const response = await fetch("https://openrouter.ai/api/v1/auth/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.key)
      throw new Error(
        `OpenRouter (${response.status}): ${result.error?.message || "não foi possível concluir o login."}`,
      );
    return { key: result.key, userId: result.user_id || undefined };
  } finally {
    clearTimeout(timer);
    server.close();
  }
});

ipcMain.on("provider:cancel", (_event, id) => providerRequests.get(String(id))?.abort());
function normalizeOpenverseImage(item) {
  const image = {
    id: String(item.id || ""),
    title: String(item.title || "Imagem sem título").slice(0, 300),
    creator: String(item.creator || "Autor não informado").slice(0, 200),
    license: String(item.license || "").toLowerCase(),
    licenseVersion: String(item.license_version || ""),
    licenseUrl: String(item.license_url || ""),
    url: String(item.url || ""),
    thumbnail: String(item.thumbnail || ""),
    sourceUrl: /^https:\/\//i.test(String(item.foreign_landing_url || ""))
      ? String(item.foreign_landing_url)
      : "",
    attribution: String(item.attribution || "").slice(0, 1000),
    width: Number(item.width) || 0,
    height: Number(item.height) || 0,
  };
  if (
    !image.id ||
    !/^(cc0|pdm|by|by-sa|by-nd)$/i.test(image.license) ||
    !/^https:\/\//i.test(image.url) ||
    !/^https:\/\//i.test(image.sourceUrl) ||
    !/^https:\/\//i.test(image.licenseUrl)
  )
    return null;
  try {
    if (new URL(image.licenseUrl).hostname !== "creativecommons.org") return null;
  } catch {
    return null;
  }
  return image;
}

function simplifyOpenverseQuery(query) {
  const stopWords = new Set([
    "a",
    "an",
    "and",
    "background",
    "beautiful",
    "cinematic",
    "for",
    "from",
    "high",
    "hero",
    "horizontal",
    "image",
    "large",
    "modern",
    "photo",
    "photograph",
    "professional",
    "the",
    "wide",
    "with",
  ]);
  const normalized = query
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const words = normalized.match(/[a-z0-9]{3,}/g) || [];
  return [...new Set(words.filter((word) => !stopWords.has(word)))].slice(0, 3).join(" ");
}

ipcMain.handle("assets:search-stock", async (_event, rawQuery) => {
  const query = String(rawQuery || "")
    .trim()
    .slice(0, 180);
  if (query.length < 2) throw new Error("Digite pelo menos dois termos para buscar uma imagem.");
  const broadQuery = simplifyOpenverseQuery(query);
  const searches = [
    { query, filters: { aspect_ratio: "wide", size: "large" } },
    { query, filters: {} },
    ...(broadQuery.length >= 2 && broadQuery.toLowerCase() !== query.toLowerCase()
      ? [{ query: broadQuery, filters: {} }]
      : []),
  ];
  const headers = {
    Accept: "application/json",
    "User-Agent": "LovableChatAssistantDesktop/0.2 (openverse image search)",
  };
  let lastError;
  let responseCount = 0;
  for (const search of searches) {
    const params = new URLSearchParams({
      q: search.query,
      license_type: "commercial",
      page_size: "20",
      ...search.filters,
    });
    try {
      const response = await fetch(`https://api.openverse.org/v1/images/?${params}`, {
        headers,
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        lastError = `Openverse respondeu com erro ${response.status}.`;
        continue;
      }
      const payload = await response.json();
      const rawResults = Array.isArray(payload.results) ? payload.results : [];
      responseCount += rawResults.length;
      const candidates = rawResults.map(normalizeOpenverseImage).filter(Boolean);
      if (candidates.length) return candidates.slice(0, 12);
    } catch (error) {
      lastError =
        error.name === "TimeoutError"
          ? "A busca de imagens excedeu o tempo limite."
          : "Não foi possível conectar ao Openverse.";
    }
  }
  if (!responseCount && lastError) throw new Error(lastError);
  return [];
});
ipcMain.handle("assets:download-stock", async (_event, rawUrl) => {
  let url;
  try {
    url = new URL(String(rawUrl || ""));
  } catch {
    throw new Error("O endereço da imagem é inválido.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost") ||
    /^127\.|^10\.|^192\.168\.|^169\.254\./.test(url.hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(url.hostname)
  )
    throw new Error("O endereço da imagem não é seguro para download.");
  const response = await fetch(url, {
    redirect: "error",
    headers: {
      Accept: "image/avif,image/webp,image/png,image/jpeg",
      "User-Agent": "LovableChatAssistantDesktop/0.2 (openverse image download)",
    },
  });
  const mimeType = (response.headers.get("content-type") || "").split(";")[0].toLowerCase();
  if (!response.ok || !["image/jpeg", "image/png", "image/webp"].includes(mimeType))
    throw new Error("A imagem escolhida não está disponível em um formato raster compatível.");
  const limit = 14 * 1024 * 1024;
  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > limit)
    throw new Error("A imagem encontrada é grande demais para incluir no projeto.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Não foi possível baixar a imagem selecionada.");
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("A imagem encontrada é grande demais para incluir no projeto.");
    }
    chunks.push(Buffer.from(value));
  }
  return { base64: Buffer.concat(chunks).toString("base64"), mimeType };
});
ipcMain.handle("assets:search-videos", async (_event, rawQuery) => {
  const query = String(rawQuery || "")
    .trim()
    .slice(0, 160);
  if (query.length < 2) throw new Error("Digite pelo menos dois termos para buscar um vídeo.");
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: `${query} filetype:video`,
    gsrnamespace: "6",
    gsrlimit: "30",
    prop: "videoinfo",
    viprop: "url|size|mime|extmetadata|mediatype",
    format: "json",
    origin: "*",
  });
  let response;
  try {
    response = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "LovableChatAssistantDesktop/0.2 (Wikimedia Commons video search)",
      },
      signal: AbortSignal.timeout(12000),
    });
  } catch (error) {
    throw new Error(
      error.name === "TimeoutError"
        ? "A busca de vídeos excedeu o tempo limite."
        : "Não foi possível conectar ao Wikimedia Commons.",
    );
  }
  if (!response.ok) throw new Error(`Wikimedia Commons respondeu com erro ${response.status}.`);
  const payload = await response.json();
  const pages = Object.values(payload?.query?.pages || {});
  const stripHtml = (value) =>
    String(value || "")
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&#160;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  const safeUrl = (value) => {
    try {
      const url = new URL(String(value || ""));
      return url.protocol === "https:" &&
        url.hostname === "upload.wikimedia.org" &&
        !url.username &&
        !url.password &&
        !url.port
        ? url.href
        : "";
    } catch {
      return "";
    }
  };
  const candidates = pages.flatMap((page) => {
    const info = page.videoinfo?.[0];
    const meta = info?.extmetadata || {};
    const license = stripHtml(meta.LicenseShortName?.value);
    const licenseUrl = String(meta.LicenseUrl?.value || "");
    const normalizedLicense = license.toLowerCase().replace(/\s+/g, " ");
    const allowedLicense =
      /^(cc0|public domain|pdm|cc by(?:-sa)?(?:\s|$))/i.test(normalizedLicense) &&
      !/review needed|non.?commercial|no.?derivatives|sampling/i.test(normalizedLicense);
    const creator =
      stripHtml(meta.Artist?.value || meta.Credit?.value).slice(0, 180) || "Autor não informado";
    const url = safeUrl(info?.url);
    const rawMimeType = String(info?.mime || "").toLowerCase();
    const mediaType = String(info?.mediatype || "").toUpperCase();
    const mimeType =
      rawMimeType === "application/ogg" && mediaType === "VIDEO" ? "video/ogg" : rawMimeType;
    const duration = Number(info?.duration) || 0;
    const size = Number(info?.size) || 0;
    const width = Number(info?.width) || 0;
    const height = Number(info?.height) || 0;
    const sourceUrl = `https://commons.wikimedia.org/wiki/${encodeURIComponent(String(page.title || "").replace(/ /g, "_"))}`;
    if (
      !url ||
      mediaType !== "VIDEO" ||
      !/^video\/(?:webm|mp4|ogg)$/.test(mimeType) ||
      !allowedLicense ||
      !/^https:\/\/(?:creativecommons\.org|commons\.wikimedia\.org)\//i.test(licenseUrl) ||
      duration < 2 ||
      duration > 12 ||
      size < 1 ||
      size > 18 * 1024 * 1024 ||
      Math.max(width, height) < 480 ||
      /license review needed/i.test(JSON.stringify(meta))
    )
      return [];
    return [
      {
        id: String(page.pageid),
        title: stripHtml(page.title)
          .replace(/^File:/, "")
          .slice(0, 260),
        creator,
        license,
        licenseUrl,
        url,
        sourceUrl,
        mimeType,
        width,
        height,
        duration,
        size,
      },
    ];
  });
  return candidates.slice(0, 12);
});
ipcMain.handle("assets:download-video", async (_event, rawUrl) => {
  let url;
  try {
    url = new URL(String(rawUrl || ""));
  } catch {
    throw new Error("O endereço do vídeo é inválido.");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "upload.wikimedia.org" ||
    url.username ||
    url.password ||
    url.port
  )
    throw new Error("O endereço do vídeo não é seguro para download.");
  const response = await fetch(url, {
    redirect: "error",
    headers: {
      Accept: "video/webm,video/mp4,video/ogg",
      "User-Agent": "LovableChatAssistantDesktop/0.2 (Wikimedia Commons video download)",
    },
    signal: AbortSignal.timeout(30000),
  });
  const responseMimeType = (response.headers.get("content-type") || "").split(";")[0].toLowerCase();
  const mimeType = responseMimeType === "application/ogg" ? "video/ogg" : responseMimeType;
  if (!response.ok || !["video/webm", "video/mp4", "video/ogg"].includes(mimeType))
    throw new Error("O vídeo escolhido não está disponível em formato compatível.");
  const limit = 18 * 1024 * 1024;
  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > limit)
    throw new Error("O vídeo encontrado é grande demais para incluir no projeto.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Não foi possível baixar o vídeo selecionado.");
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("O vídeo encontrado é grande demais para incluir no projeto.");
    }
    chunks.push(Buffer.from(value));
  }
  return { base64: Buffer.concat(chunks).toString("base64"), mimeType };
});
ipcMain.handle("provider:request", async (_event, input) => {
  const id = String(input?.id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Identificador de solicitação inválido.");
  const url = new URL(String(input?.url || ""));
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && localHost)) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Endereço do provedor bloqueado.");
  const method = String(input?.method || "GET").toUpperCase();
  if (!["GET", "POST"].includes(method)) throw new Error("Método do provedor bloqueado.");
  const headers = {};
  for (const [key, value] of Object.entries(input?.headers || {})) {
    if (
      /^(authorization|content-type|x-goog-api-key|api-key|anthropic-version|anthropic-beta|http-referer|x-title)$/i.test(
        key,
      )
    )
      headers[key] = String(value);
  }
  const controller = new AbortController();
  providerRequests.set(id, controller);
  try {
    const response = await fetch(url, {
      method,
      headers,
      ...(typeof input.body === "string" ? { body: input.body } : {}),
      signal: controller.signal,
    });
    const responseHeaders = {};
    for (const key of ["content-type", "x-ratelimit-reset", "retry-after"]) {
      const value = response.headers.get(key);
      if (value) responseHeaders[key] = value;
    }
    return { status: response.status, headers: responseHeaders, body: await response.text() };
  } finally {
    providerRequests.delete(id);
  }
});

async function getCurrentUser() {
  if (!ghToken) return null;
  try {
    const user = await githubRequest("/user");
    return { login: user.login, name: user.name || user.login, avatar: user.avatar_url };
  } catch (error) {
    if (error?.status === 401) {
      ghToken = "";
      return null;
    }
    throw error;
  }
}

ipcMain.handle("github:status", async () => getCurrentUser());
ipcMain.handle("github:login", async () => {
  loginAbort?.abort();
  loginAbort = new AbortController();
  const signal = loginAbort.signal;
  const deviceResponse = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, scope: "repo" }),
    signal,
  });
  const device = await deviceResponse.json();
  if (!device.device_code)
    throw new Error(device.error_description || "Não foi possível iniciar o login GitHub.");
  send("github:device", { code: device.user_code, url: device.verification_uri });
  await shell.openExternal(device.verification_uri);
  let delay = Number(device.interval || 5) * 1000;
  const expires = Date.now() + Number(device.expires_in || 900) * 1000;
  while (Date.now() < expires) {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(resolve, delay);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timeout);
          reject(new Error("Login cancelado."));
        },
        { once: true },
      );
    });
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        device_code: device.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal,
    });
    const result = await response.json();
    if (result.access_token) {
      await storeToken(result.access_token);
      loginAbort = null;
      return await getCurrentUser();
    }
    if (result.error === "slow_down") delay += 5000;
    else if (result.error !== "authorization_pending")
      throw new Error(result.error_description || `Login GitHub: ${result.error}`);
  }
  throw new Error("O código de acesso expirou. Tente conectar novamente.");
});
ipcMain.handle("github:logout", async () => {
  loginAbort?.abort();
  loginAbort = null;
  ghToken = "";
  selectedRepo = null;
  await fs.rm(path.join(app.getPath("userData"), "github-token.enc"), { force: true });
  return true;
});
ipcMain.handle("github:repos", async () => {
  const repos = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await githubRequest(
      `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`,
    );
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos.map((repo) => ({
    full_name: repo.full_name,
    name: repo.name,
    private: repo.private,
    default_branch: repo.default_branch,
    description: repo.description || "",
    updated_at: repo.updated_at,
  }));
});
ipcMain.handle("github:create-repo", async (_event, input) => {
  const name = String(input?.name || "").trim();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name))
    throw new Error("Use um nome de repositório com letras, números, ponto, hífen ou sublinhado.");
  const created = await githubRequest("/user/repos", {
    method: "POST",
    body: JSON.stringify({
      name,
      description: String(input.description || "").slice(0, 350),
      private: input.private !== false,
      auto_init: true,
    }),
  });
  const repo = {
    full_name: created.full_name,
    name: created.name,
    private: created.private,
    default_branch: created.default_branch || "main",
    description: created.description || "",
  };
  if (input.starter !== false) await addStarterWebsite(repo);
  return repo;
});

async function addStarterWebsite(repo) {
  const base = `/repos/${repo.full_name}`;
  const branchPath = `/git/ref/heads/${encodeURIComponent(repo.default_branch)}`;
  const baseSha = (await githubRequest(`${base}${branchPath}`)).object.sha;
  const previous = await githubRequest(`${base}/git/commits/${baseSha}`);
  const files = {
    "package.json":
      JSON.stringify(
        {
          name:
            repo.name
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, "-")
              .replace(/^-+|-+$/g, "") || "new-project",
          private: true,
          version: "0.1.0",
          scripts: { dev: "node server.cjs" },
        },
        null,
        2,
      ) + "\n",
    "server.cjs":
      "const http = require('node:http');\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst root = process.cwd();\nconst types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };\nhttp.createServer((req, res) => {\n  let pathname; try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400).end(); return; }\n  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\\/+/, '');\n  const target = path.resolve(root, relative);\n  if (!target.startsWith(root + path.sep)) { res.writeHead(403).end('Forbidden'); return; }\n  fs.readFile(target, (error, data) => { if (error) { res.writeHead(404).end('Not found'); return; } res.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(data); });\n}).listen(0, '127.0.0.1', function () { console.log('Local: http://127.0.0.1:' + this.address().port); });\n",
    "index.html":
      '<!doctype html>\n<html lang="pt-BR">\n<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#101710"><title>' +
      repo.name +
      '</title><link rel="stylesheet" href="/src/style.css"></head>\n<body><main><div class="badge"><span></span> SEU NOVO PROJETO</div><h1>Uma ideia nova<br><em>começa aqui.</em></h1><p>Seu projeto já está conectado ao GitHub e pronto para ganhar forma. Abra o Lovable Chat Assistant e peça a primeira alteração.</p><a href="https://github.com/' +
      repo.full_name +
      '" target="_blank" rel="noreferrer">Ver repositório <b>↗</b></a><footer>Feito para construir, testar e evoluir.</footer></main><div class="orb orb-one"></div><div class="orb orb-two"></div></body>\n</html>\n',
    "src/style.css":
      ":root{font-family:Inter,ui-sans-serif,system-ui,sans-serif;color:#edf4ed;background:#0c100d;font-synthesis:none;text-rendering:optimizeLegibility}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;overflow:hidden;background:radial-gradient(ellipse at 75% 35%,#19291d 0,transparent 38%),#0c100d}main{position:relative;z-index:1;width:min(740px,90vw);padding:64px 0}.badge{display:inline-flex;align-items:center;gap:9px;border:1px solid #35473a;border-radius:30px;padding:8px 13px;color:#a5b9a8;font-size:11px;letter-spacing:1.4px}.badge span{width:7px;height:7px;border-radius:50%;background:#5add79;box-shadow:0 0 14px #5add79}h1{font-size:clamp(48px,8vw,82px);line-height:.98;letter-spacing:-5px;margin:32px 0 20px;font-weight:720}h1 em{font-style:normal;color:#62d981}p{max-width:510px;color:#a8b4aa;line-height:1.8;font-size:17px;margin-bottom:31px}a{display:inline-flex;align-items:center;gap:24px;padding:13px 18px;border-radius:9px;background:#5bd67b;color:#0b140d;text-decoration:none;font-weight:700}a b{font-size:18px}footer{margin-top:72px;color:#68766a;font-size:12px}.orb{position:fixed;border:1px solid #334a37;border-radius:50%;opacity:.23}.orb-one{width:450px;height:450px;right:-145px;top:-110px}.orb-two{width:590px;height:590px;right:-210px;top:-180px}@media(max-width:600px){h1{letter-spacing:-3px}p{font-size:15px}main{padding:40px 0}}\n",
    ".gitignore": "node_modules/\n.DS_Store\n",
  };
  const tree = [];
  for (const [filePath, content] of Object.entries(files)) {
    const blob = await githubRequest(`${base}/git/blobs`, {
      method: "POST",
      body: JSON.stringify({ content, encoding: "utf-8" }),
    });
    tree.push({ path: filePath, mode: "100644", type: "blob", sha: blob.sha });
  }
  const nextTree = await githubRequest(`${base}/git/trees`, {
    method: "POST",
    body: JSON.stringify({ base_tree: previous.tree.sha, tree }),
  });
  const commit = await githubRequest(`${base}/git/commits`, {
    method: "POST",
    body: JSON.stringify({
      message: "chore: add starter website",
      tree: nextTree.sha,
      parents: [baseSha],
    }),
  });
  const currentSha = (await githubRequest(`${base}${branchPath}`)).object.sha;
  if (currentSha !== baseSha)
    throw new Error(
      "O repositório mudou durante a criação do projeto. As alterações não foram aplicadas.",
    );
  await githubRequest(`${base}${branchPath}`, {
    method: "PATCH",
    body: JSON.stringify({ sha: commit.sha, force: false }),
  });
}
function prepareRepository(fullName, branch) {
  const key = `${fullName}@${branch}`;
  if (repositoryPreparation?.key === key) return repositoryPreparation.promise;
  const promise = (async () => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(fullName) || !branch || branch.includes("\0"))
      throw new Error("Selecione um repositório GitHub válido.");
    const ref = await githubRequest(
      `/repos/${fullName}/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    if (
      preparedWorkspace?.repo === fullName &&
      preparedWorkspace?.branch === branch &&
      preparedWorkspace?.base === ref.object.sha
    ) {
      selectedRepo = {
        full_name: fullName,
        default_branch: branch,
        base: ref.object.sha,
        changes: [],
      };
      if (preparedWorkspace.dependencyError) {
        send("preview:status", {
          state: "error",
          message: `Repositório sincronizado. O chat está disponível, mas as dependências da prévia precisam ser corrigidas. ${preparedWorkspace.dependencyError.split("\n")[0]} Abra “Ver saída do processo” para ver os detalhes.`,
        });
      } else if (!projectProcess && !staticPreviewServer && preparedWorkspace.manifest) {
        clonePath = preparedWorkspace.root;
        startLocalServer(clonePath, preparedWorkspace.manifest);
      } else if (
        !projectProcess &&
        !staticPreviewServer &&
        (await hasStaticIndex(preparedWorkspace.root))
      ) {
        clonePath = preparedWorkspace.root;
        startStaticPreviewServer(clonePath, previewRunId);
      } else if (!preparedWorkspace.manifest && !(await hasStaticIndex(preparedWorkspace.root)))
        send("preview:status", {
          state: "prepared",
          message:
            "Repositório baixado. Ainda não há um app executável; peça ao chat para criar o projeto e a prévia ficará disponível depois.",
        });
      return {
        full_name: fullName,
        default_branch: branch,
        prepared: true,
        previewReady: !preparedWorkspace.dependencyError,
        dependencyError: preparedWorkspace.dependencyError?.split("\n")[0],
      };
    }
    await stopProject();
    preparedWorkspace = undefined;
    selectedRepo = { full_name: fullName, default_branch: branch };
    const runId = ++previewRunId;
    try {
      selectedRepo.base = ref.object.sha;
      const downloaded = await downloadRepoToWorkspace(runId, { allowUnrunnable: true });
      if (runId !== previewRunId) throw new Error("Preparação cancelada.");
      let dependencyError = "";
      if (downloaded.manifest) {
        try {
          await installPreviewDependencies(downloaded.root, downloaded.manifest, runId);
        } catch (error) {
          if (runId !== previewRunId) throw error;
          dependencyError = error instanceof Error ? error.message : String(error);
        }
      }
      preparedWorkspace = {
        ...downloaded,
        repo: fullName,
        branch,
        base: selectedRepo.base,
        dependencyError,
      };
      clonePath = preparedWorkspace.root;
      if (preparedWorkspace.manifest) {
        if (dependencyError) {
          send("preview:status", {
            state: "error",
            message: `Repositório ${fullName} sincronizado; o chat continua disponível. Não foi possível preparar a prévia automaticamente. ${dependencyError.split("\n")[0]} Abra “Ver saída do processo” para ver os detalhes.`,
          });
        } else {
          startLocalServer(clonePath, preparedWorkspace.manifest);
          send("preview:status", {
            state: "prepared",
            message: `Projeto ${fullName} baixado e pronto para prévia.`,
          });
        }
      } else if (await hasStaticIndex(clonePath)) {
        startStaticPreviewServer(clonePath, runId);
        send("preview:status", {
          state: "prepared",
          message: `Página HTML de ${fullName} baixada e pronta para prévia estática.`,
        });
      } else {
        send("preview:status", {
          state: "prepared",
          message: `Repositório ${fullName} baixado. O chat pode criar a estrutura do projeto; a prévia será iniciada quando houver um package.json válido com script dev.`,
        });
      }
      return {
        full_name: fullName,
        default_branch: branch,
        prepared: true,
        previewReady: !dependencyError,
        dependencyError: dependencyError ? dependencyError.split("\n")[0] : undefined,
      };
    } catch (error) {
      send("preview:status", {
        state: "error",
        message: error.message || "Não foi possível preparar o repositório.",
      });
      throw error;
    }
  })();
  repositoryPreparation = { key, promise };
  void promise.then(
    () => {
      if (repositoryPreparation?.promise === promise) repositoryPreparation = undefined;
    },
    () => {
      if (repositoryPreparation?.promise === promise) repositoryPreparation = undefined;
    },
  );
  return promise;
}

ipcMain.handle("github:select-repo", (_event, input) =>
  prepareRepository(String(input?.full_name || ""), String(input?.default_branch || "main")),
);

ipcMain.handle("workspace:read-working-files", async (_event, input) => {
  const repo = String(input?.repo || "");
  const paths = Array.isArray(input?.paths) ? input.paths : [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || paths.length > 40)
    throw new Error("Não foi possível ler os arquivos locais solicitados.");
  const root = projectWorkspacePath(repo);
  const snapshots = [];
  for (const value of [...new Set(paths)]) {
    const relative = String(value || "").replace(/\\/g, "/");
    if (
      !relative ||
      /(^|\/)(\.env(?:\.|$)|\.npmrc|\.pypirc|\.git|node_modules|dist|build|credentials[^/]*|id_(?:rsa|ed25519)|secrets?)(\/|$)/i.test(
        relative,
      ) ||
      /\.(?:pem|key|p12|pfx|crt|cer)$/i.test(relative)
    )
      throw new Error(`Leitura local bloqueada para o caminho sensível ou protegido: ${relative}`);
    const destination = safeWorkspaceFile(root, relative);
    let bytes;
    try {
      bytes = await fs.readFile(destination);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (bytes.byteLength > MAX_FILE_BYTES)
      throw new Error(`Arquivo local grande demais para reconciliar: ${relative}`);
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`Arquivo binário não pode ser reconciliado automaticamente: ${relative}`);
    }
    if (content.includes("\0"))
      throw new Error(`Arquivo binário não pode ser reconciliado automaticamente: ${relative}`);
    snapshots.push({ path: relative, sha: gitBlobSha(bytes), content, mode: "100644" });
  }
  return snapshots;
});

function safeWorkspaceFile(root, value) {
  const relative = path.normalize(String(value || ""));
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative
      .split(path.sep)
      .some((part) => !part || part === "." || part === ".." || part === ".git")
  )
    throw new Error("A alteração contém um caminho inválido para a pasta local.");
  const destination = path.resolve(root, relative);
  if (!destination.startsWith(root + path.sep))
    throw new Error("A alteração tenta sair da pasta local do projeto.");
  return destination;
}

async function writeWorkspaceFile(destination, content) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.lca-${process.pid}-${crypto.randomBytes(5).toString("hex")}.tmp`;
  await fs.writeFile(temporary, content, { mode: 0o600 });
  await fs.rename(temporary, destination);
}

ipcMain.handle("workspace:save-working-changes", async (_event, input) => {
  const repo = String(input?.repo || "");
  const branch = String(input?.branch || "");
  const base = String(input?.base || "");
  const changes = Array.isArray(input?.changes) ? input.changes : [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !branch || !/^[0-9a-f]{40}$/i.test(base))
    throw new Error("Não foi possível salvar as alterações locais: projeto ou revisão inválida.");
  const root = projectWorkspacePath(repo);
  await fs.mkdir(root, { recursive: true });
  const metadata = await readWorkspaceMetadata(root);
  const previousWorking = metadata.workingTree || {};
  const previousHashes =
    previousWorking.hashes && typeof previousWorking.hashes === "object"
      ? previousWorking.hashes
      : {};
  const operations = [];
  for (const change of changes) {
    const destination = safeWorkspaceFile(root, change?.path);
    const content =
      change.encoding === "base64"
        ? Buffer.from(String(change.content || ""), "base64")
        : Buffer.from(String(change.content ?? ""), "utf8");
    if (change.operation !== "delete" && content.byteLength > MAX_FILE_BYTES)
      throw new Error(`Arquivo grande demais para salvar localmente: ${change.path}`);
    let current;
    try {
      current = await fs.readFile(destination);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const pathKey = String(change.path);
    const localOriginal = change.localOriginal;
    const wasReadForMerge =
      Boolean(current) &&
      localOriginal?.path === pathKey &&
      typeof localOriginal.sha === "string" &&
      gitBlobSha(current) === localOriginal.sha;
    const matchesDisk =
      (change.operation === "delete" && !current) ||
      (change.operation !== "delete" && Boolean(current) && current.equals(content));

    if (!matchesDisk && !wasReadForMerge) {
      if (Object.hasOwn(previousHashes, pathKey)) {
        const expectedHash = previousHashes[pathKey];
        if (
          (expectedHash === null && current) ||
          (typeof expectedHash === "string" && (!current || gitBlobSha(current) !== expectedHash))
        )
          throw new Error(
            `O arquivo local ${pathKey} foi alterado fora do assistente desde a última proposta. A versão local foi preservada; integre essas alterações antes de continuar.`,
          );
      } else if (change.operation === "create") {
        if (current)
          throw new Error(
            `Já existe uma versão local diferente de ${pathKey}. Ela foi preservada; revise antes de criar o arquivo.`,
          );
      } else if (
        change.operation === "update" &&
        change.original?.sha &&
        (!current || gitBlobSha(current) !== change.original.sha)
      ) {
        throw new Error(
          `O arquivo local ${pathKey} difere da revisão usada como base. A versão local foi preservada para evitar sobrescrita.`,
        );
      }
    }
    operations.push({ destination, change, content });
  }
  for (const { destination, change, content } of operations) {
    if (change.operation === "delete") await fs.rm(destination, { force: true });
    else await writeWorkspaceFile(destination, content);
  }
  const hashes = Object.fromEntries(
    operations.map(({ change, content }) => [
      String(change.path),
      change.operation === "delete" ? null : gitBlobSha(content),
    ]),
  );
  await writeWorkspaceMetadata(root, {
    ...metadata,
    repo,
    branch,
    workingTree: {
      base,
      paths: changes.map((change) => String(change.path)),
      operations: Object.fromEntries(
        changes.map((change) => [String(change.path), String(change.operation)]),
      ),
      hashes,
    },
  });
  return true;
});

ipcMain.handle("workspace:restore-working-changes", async (_event, input) => {
  const repo = String(input?.repo || "");
  const changes = Array.isArray(input?.changes) ? input.changes : [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Repositório local inválido.");
  const root = projectWorkspacePath(repo);
  const metadata = await readWorkspaceMetadata(root);
  const previousHashes =
    metadata.workingTree?.hashes && typeof metadata.workingTree.hashes === "object"
      ? metadata.workingTree.hashes
      : {};
  const operations = [];
  for (const change of changes) {
    const pathKey = String(change?.path || "");
    const destination = safeWorkspaceFile(root, pathKey);
    let current;
    try {
      current = await fs.readFile(destination);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const expected =
      change.operation === "delete"
        ? null
        : change.encoding === "base64"
          ? Buffer.from(String(change.content || ""), "base64")
          : Buffer.from(String(change.content ?? ""), "utf8");
    const matchesExpected =
      (expected === null && !current) || (expected && Boolean(current) && current.equals(expected));
    if (!matchesExpected) {
      if (Object.hasOwn(previousHashes, pathKey))
        throw new Error(
          `O arquivo local ${change.path} mudou fora da proposta. A versão local foi preservada para evitar perda de trabalho.`,
        );
      // This proposal never overwrote the local file, so leave disk content untouched on discard.
      continue;
    }
    operations.push({ destination, change });
  }
  for (const { destination, change } of operations) {
    const fallback = change.localOriginal ?? change.original;
    if (!fallback) await fs.rm(destination, { force: true });
    else await writeWorkspaceFile(destination, Buffer.from(fallback.content, "utf8"));
  }
  const { workingTree: _workingTree, ...rest } = metadata;
  await writeWorkspaceMetadata(root, rest);
  return true;
});

async function downloadRepoToWorkspace(runId, { allowUnrunnable = false } = {}) {
  if (!selectedRepo) throw new Error("Selecione um repositório primeiro.");
  send("preview:status", {
    state: "downloading",
    message: `Sincronizando ${selectedRepo.full_name} na pasta local…`,
  });
  const treeRef = selectedRepo.base || encodeURIComponent(selectedRepo.default_branch);
  const tree = await githubRequest(
    `/repos/${selectedRepo.full_name}/git/trees/${treeRef}?recursive=1`,
  );
  if (tree.truncated)
    throw new Error("O repositório é grande demais para baixar em uma única etapa.");
  const files = tree.tree.filter(
    (item) =>
      item.type === "blob" && item.path && !item.path.split("/").some((part) => part === ".git"),
  );
  if (files.length > MAX_FILES)
    throw new Error(
      `O projeto contém mais de ${MAX_FILES} arquivos. Reduza o tamanho antes de visualizar.`,
    );
  const size = files.reduce((total, file) => total + (file.size || 0), 0);
  if (size > MAX_REPO_BYTES)
    throw new Error("O projeto excede o limite de 200 MB para prévia local.");
  if (!files.length && !allowUnrunnable)
    throw new Error(
      "Este repositório ainda não tem arquivos. Crie o projeto ou adicione um arquivo antes de visualizar.",
    );
  const root = projectWorkspacePath(selectedRepo.full_name);
  await fs.mkdir(root, { recursive: true });
  const metadata = await readWorkspaceMetadata(root);
  const previousFiles = metadata.files && typeof metadata.files === "object" ? metadata.files : {};
  const nextFiles = Object.fromEntries(files.map((file) => [file.path, file.sha]));
  const workingPaths = new Set(
    Array.isArray(metadata.workingTree?.paths) ? metadata.workingTree.paths : [],
  );
  const workingOperations = metadata.workingTree?.operations || {};
  for (const relativePath of workingPaths) {
    const previousSha = previousFiles[relativePath];
    const remoteSha = nextFiles[relativePath];
    const operation = workingOperations[relativePath];
    if (previousSha && !remoteSha && operation === "delete") continue;
    if ((previousSha && remoteSha !== previousSha) || (!previousSha && remoteSha))
      throw new Error(
        `A branch do GitHub alterou ${relativePath}, que também tem alterações locais pendentes. O arquivo local foi preservado; resolva esse conflito antes de sincronizar.`,
      );
  }
  try {
    let processed = 0;
    for (let i = 0; i < files.length; i += 8) {
      if (runId !== previewRunId) throw new Error("Prévia cancelada.");
      const batch = files.slice(i, i + 8);
      await Promise.all(
        batch.map(async (file) => {
          if ((file.size || 0) > MAX_FILE_BYTES) {
            processed += 1;
            return;
          }
          const relative = path.normalize(file.path);
          if (path.isAbsolute(relative) || relative.split(path.sep).some((part) => part === "..")) {
            processed += 1;
            return;
          }
          const destination = path.resolve(root, relative);
          if (!destination.startsWith(root + path.sep)) {
            processed += 1;
            return;
          }
          if (workingPaths.has(file.path)) {
            processed += 1;
            return;
          }
          const previousSha = previousFiles[file.path];
          let localExists = false;
          try {
            const existing = await fs.readFile(destination);
            localExists = true;
            const localSha = gitBlobSha(existing);
            if (localSha === file.sha) {
              processed += 1;
              return;
            }
            if ((previousSha && localSha !== previousSha) || !previousSha)
              throw new Error(
                `O arquivo local ${file.path} tem conteúdo criado ou alterado fora do app e também existe no GitHub. A sincronização foi pausada para preservar esse conteúdo.`,
              );
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          if (previousSha && !localExists)
            throw new Error(
              `O arquivo local ${file.path} foi removido fora do app e também existe no GitHub. A sincronização foi pausada para preservar essa alteração.`,
            );
          if (previousSha === file.sha && localExists) {
            processed += 1;
            return;
          }
          const blob = await githubRequest(
            `/repos/${selectedRepo.full_name}/git/blobs/${file.sha}`,
          );
          if (blob.encoding !== "base64") {
            processed += 1;
            return;
          }
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.writeFile(destination, Buffer.from(blob.content.replace(/\s/g, ""), "base64"));
          processed += 1;
          if (processed % 12 === 0 || processed === files.length)
            send("preview:status", {
              state: "downloading",
              message: `Baixando arquivos… ${processed}/${files.length}`,
            });
        }),
      );
    }
    for (const [relativePath, previousSha] of Object.entries(previousFiles)) {
      if (Object.hasOwn(nextFiles, relativePath)) continue;
      const relative = path.normalize(relativePath);
      if (
        !relative ||
        path.isAbsolute(relative) ||
        relative.split(path.sep).some((part) => part === ".." || part === ".git")
      )
        continue;
      const destination = path.resolve(root, relative);
      if (!destination.startsWith(root + path.sep)) continue;
      try {
        const existing = await fs.readFile(destination);
        if (gitBlobSha(existing) !== previousSha)
          throw new Error(
            `O arquivo local ${relativePath} tem alterações que ainda não foram sincronizadas e seria excluído pelo GitHub. Faça uma cópia antes de atualizar.`,
          );
        await fs.rm(destination, { force: true });
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    for (const change of selectedRepo.changes || []) {
      if (runId !== previewRunId) throw new Error("Prévia cancelada.");
      const relative = path.normalize(String(change.path || ""));
      if (
        !relative ||
        path.isAbsolute(relative) ||
        relative.split(path.sep).some((part) => part === ".." || part === ".git")
      )
        throw new Error("A proposta contém um caminho inválido para a prévia.");
      const destination = path.resolve(root, relative);
      if (!destination.startsWith(root + path.sep))
        throw new Error("A proposta tenta sair da pasta do projeto.");
      if (change.operation === "delete") await fs.rm(destination, { force: true });
      else {
        const content =
          change.encoding === "base64"
            ? Buffer.from(change.content, "base64")
            : Buffer.from(String(change.content ?? ""), "utf8");
        if (content.byteLength > MAX_FILE_BYTES)
          throw new Error(`Arquivo grande demais para prévia: ${change.path}`);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content);
      }
    }
    const manifestPath = path.join(root, "package.json");
    let manifest;
    let previewIssue = "";
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    } catch {
      if (!allowUnrunnable)
        throw new Error(
          "O repositório foi baixado, mas não contém um package.json válido para iniciar uma prévia web.",
        );
      manifest = null;
      previewIssue = "Ainda não há um package.json válido.";
    }
    if (manifest && !manifest.scripts?.dev) {
      if (!allowUnrunnable)
        throw new Error(
          'O repositório precisa ter um script "dev" em package.json para abrir a prévia.',
        );
      manifest = null;
      previewIssue = "O package.json ainda não tem um script dev.";
    }
    if (runId !== previewRunId) throw new Error("Prévia cancelada.");
    await writeWorkspaceMetadata(root, {
      ...metadata,
      repo: selectedRepo.full_name,
      branch: selectedRepo.default_branch,
      base: selectedRepo.base,
      files: nextFiles,
      workingTree: metadata.workingTree
        ? { ...metadata.workingTree, base: selectedRepo.base }
        : undefined,
    });
    return { root, manifest, previewIssue, files: files.map((file) => file.path) };
  } catch (error) {
    throw error;
  }
}

function startLocalServer(root, manifest) {
  const windows = process.platform === "win32";
  const bunCommand = windows ? "bun.cmd" : "bun";
  const npmCommand = windows ? "npm.cmd" : "npm";
  const hasBunLock =
    require("node:fs").existsSync(path.join(root, "bun.lock")) ||
    require("node:fs").existsSync(path.join(root, "bun.lockb"));
  const bunCheck = hasBunLock
    ? spawnSync(bunCommand, ["--version"], {
        cwd: root,
        windowsHide: true,
        shell: windows,
        stdio: "ignore",
        timeout: 5000,
      })
    : null;
  const useBun = bunCheck?.status === 0;
  const command = useBun ? bunCommand : npmCommand;
  const launch = () => {
    send("preview:status", {
      state: "starting",
      message: "Iniciando o servidor de desenvolvimento…",
    });
    const serverArgs = useBun
      ? ["run", "dev", "--host", "127.0.0.1"]
      : ["run", "dev", "--", "--host", "127.0.0.1"];
    const server = spawn(command, serverArgs, {
      cwd: root,
      windowsHide: true,
      shell: windows,
      env: { ...process.env, BROWSER: "none" },
    });
    projectProcess = server;
    let outputBuffer = "";
    let startupTimer;
    const collect = (chunk) => {
      const text = chunk.toString();
      send("preview:output", text);
      outputBuffer = (outputBuffer + text.replace(/\u001b\[[0-9;]*m/g, "")).slice(-12000);
      const match = outputBuffer.match(
        /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+(?:\/[^\s]*)?/i,
      );
      if (match) {
        localUrl = match[0].replace("0.0.0.0", "127.0.0.1").replace(/\/$/, "");
        send("preview:url", localUrl);
        send("preview:status", { state: "running", message: `Prévia local ativa em ${localUrl}` });
        clearTimeout(startupTimer);
      }
    };
    server.stdout.on("data", collect);
    server.stderr.on("data", collect);
    startupTimer = setTimeout(() => {
      if (projectProcess !== server || localUrl) return;
      send("preview:status", {
        state: "error",
        message:
          "O servidor não informou uma URL após 60 segundos. Confira os logs; veja se o projeto possui um script dev que inicia um servidor web.",
      });
      if (process.platform === "win32" && server.pid)
        spawn("taskkill", ["/pid", String(server.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
      else server.kill("SIGTERM");
    }, 60000);
    server.on("error", (error) => {
      clearTimeout(startupTimer);
      if (projectProcess !== server) return;
      send("preview:status", {
        state: "error",
        message: `Não foi possível iniciar o servidor: ${error.message}`,
      });
      projectProcess = null;
    });
    server.on("exit", (code) => {
      clearTimeout(startupTimer);
      if (projectProcess !== server) return;
      projectProcess = null;
      localUrl = "";
      send("preview:status", {
        state: code === 0 ? "stopped" : "error",
        message:
          code === 0
            ? `Servidor encerrado (${code}).`
            : `O servidor encerrou com erro (${code ?? "sem código"}). Confira a saída do processo.`,
      });
    });
  };
  launch();
}

function startStaticPreviewServer(root, runId) {
  const mimeTypes = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
  };
  const rootPath = path.resolve(root);
  const staticServer = http.createServer(async (request, response) => {
    if (!["GET", "HEAD"].includes(request.method || "GET")) {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    try {
      const pathname = decodeURIComponent(new URL(request.url || "/", "http://127.0.0.1").pathname);
      if (pathname.includes("\0")) throw new Error("invalid path");
      let target = path.resolve(rootPath, `.${pathname}`);
      if (target !== rootPath && !target.startsWith(rootPath + path.sep)) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      let stat;
      try {
        stat = await fs.stat(target);
      } catch {
        // Route-style paths in single-page apps resolve to the project's index file.
        if (path.extname(pathname)) {
          response.writeHead(404).end("Not found");
          return;
        }
        target = path.join(rootPath, "index.html");
        stat = await fs.stat(target);
      }
      if (stat.isDirectory()) {
        target = path.join(target, "index.html");
        stat = await fs.stat(target);
      }
      const realRoot = await fs.realpath(rootPath);
      const realTarget = await fs.realpath(target);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      if (!stat.isFile()) {
        response.writeHead(404).end("Not found");
        return;
      }
      response.writeHead(200, {
        "Content-Type":
          mimeTypes[path.extname(realTarget).toLowerCase()] || "application/octet-stream",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      if (request.method === "HEAD") response.end();
      else require("node:fs").createReadStream(realTarget).pipe(response);
    } catch {
      response.writeHead(400).end("Invalid request");
    }
  });
  staticPreviewServer = staticServer;
  send("preview:status", { state: "starting", message: "Abrindo a página HTML estática…" });
  staticServer.once("error", (error) => {
    if (staticPreviewServer !== staticServer) return;
    staticPreviewServer = null;
    localUrl = "";
    send("preview:status", {
      state: "error",
      message: `Não foi possível iniciar a prévia estática: ${error.message}`,
    });
  });
  staticServer.listen(0, "127.0.0.1", () => {
    if (runId !== previewRunId || staticPreviewServer !== staticServer) {
      staticServer.close();
      return;
    }
    const address = staticServer.address();
    if (!address || typeof address === "string") {
      staticServer.close();
      staticPreviewServer = null;
      send("preview:status", {
        state: "error",
        message: "Não foi possível reservar uma porta para a prévia estática.",
      });
      return;
    }
    localUrl = `http://127.0.0.1:${address.port}`;
    send("preview:url", localUrl);
    send("preview:status", { state: "running", message: `Prévia HTML local ativa em ${localUrl}` });
  });
}

async function hasStaticIndex(root) {
  try {
    return (await fs.stat(path.join(root, "index.html"))).isFile();
  } catch {
    return false;
  }
}

function previewSelectorScript(enabled) {
  return `(() => {
    const key = '__lovableChatAssistantSelector';
    window[key]?.cleanup?.();
    delete window[key];
    if (!${Boolean(enabled)}) return true;
    const doc = document;
    const outline = doc.createElement('div');
    const caption = doc.createElement('div');
    const cursorStyle = doc.createElement('style');
    outline.style.cssText = 'position:fixed;display:none;pointer-events:none;z-index:2147483646;border:2px solid #55d879;background:rgba(85,216,121,.12);border-radius:3px;box-shadow:0 0 0 1px rgba(4,16,8,.55);';
    caption.style.cssText = 'position:fixed;display:none;pointer-events:none;z-index:2147483647;padding:2px 7px;border-radius:4px;background:#55d879;color:#07140b;font:600 11px/18px system-ui,sans-serif;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    cursorStyle.textContent = 'html.lca-selecting,html.lca-selecting *{cursor:crosshair!important}';
    doc.documentElement.append(cursorStyle, outline, caption);
    doc.documentElement.classList.add('lca-selecting');
    let selected = null;
    const choose = element => element.closest('button,a,input,textarea,select,[role="button"],[data-testid]')
      || element.closest('section,article,main,header,footer,nav,aside,form,li,[role="region"]')
      || element;
    const update = element => {
      if (!element || element === doc.documentElement || element === doc.body || ['SCRIPT','STYLE'].includes(element.tagName)) {
        selected = null; outline.style.display = 'none'; caption.style.display = 'none'; return;
      }
      selected = choose(element);
      const rect = selected.getBoundingClientRect();
      outline.style.display = 'block';
      outline.style.left = Math.max(0, rect.left) + 'px';
      outline.style.top = Math.max(0, rect.top) + 'px';
      outline.style.width = Math.max(0, rect.width) + 'px';
      outline.style.height = Math.max(0, rect.height) + 'px';
      const label = selected.id ? selected.tagName.toLowerCase() + '#' + selected.id : selected.tagName.toLowerCase() + (selected.classList?.length ? '.' + [...selected.classList].slice(0,2).join('.') : '');
      caption.textContent = label;
      caption.style.display = 'block';
      caption.style.left = Math.max(0, rect.left) + 'px';
      caption.style.top = Math.max(0, rect.top - 23) + 'px';
    };
    const onPointerOver = event => {
      const raw = event.target instanceof Element ? event.target : event.target?.parentElement;
      if (raw) update(raw);
    };
    const onPointerMove = () => { if (selected) update(selected); };
    const onClick = event => {
      const raw = event.target instanceof Element ? event.target : event.target?.parentElement;
      if (!raw || !selected) return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      const element = choose(raw);
      const escape = value => window.CSS?.escape ? window.CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
      const pieces = []; let node = element;
      while (node && node !== doc.body && pieces.length < 5) {
        const tag = node.tagName.toLowerCase();
        const classes = [...(node.classList || [])].filter(Boolean).slice(0,2);
        let part = tag + (node.id ? '#' + escape(node.id) : classes.map(name => '.' + escape(name)).join(''));
        const parent = node.parentElement;
        if (!node.id && parent) { const peers = [...parent.children].filter(child => child.tagName === node.tagName); if (peers.length > 1) part += ':nth-of-type(' + (peers.indexOf(node) + 1) + ')'; }
        pieces.unshift(part); if (node.id) break; node = parent;
      }
      const ariaLabel = element.getAttribute('aria-label') || '';
      const text = (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0,320);
      const id = element.id || ''; const classes = [...(element.classList || [])].slice(0,8);
      const tag = element.tagName.toLowerCase(); const role = element.getAttribute('role') || '';
      const label = (tag + (id ? ' #' + id : '') + (ariaLabel ? ' · ' + ariaLabel : text ? ' · ' + text.slice(0,100) : classes.length ? ' · .' + classes.slice(0,2).join('.') : '')).slice(0,180);
      window.parent.postMessage({ type: 'LOVABLE_PREVIEW_ELEMENT_SELECTED', target: { tag, selector: (pieces.join(' > ') || tag).slice(0,500), id, classes, role, ariaLabel: ariaLabel.slice(0,200), text, label } }, '*');
      window[key]?.cleanup?.();
    };
    const onKeyDown = event => { if (event.key === 'Escape') { window.parent.postMessage({ type: 'LOVABLE_PREVIEW_SELECTION_CANCELLED' }, '*'); window[key]?.cleanup?.(); } };
    doc.addEventListener('pointerover', onPointerOver, true);
    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('click', onClick, true);
    doc.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onPointerMove, true);
    window.addEventListener('resize', onPointerMove);
    window[key] = { cleanup() { doc.removeEventListener('pointerover', onPointerOver, true); doc.removeEventListener('pointermove', onPointerMove, true); doc.removeEventListener('click', onClick, true); doc.removeEventListener('keydown', onKeyDown, true); window.removeEventListener('scroll', onPointerMove, true); window.removeEventListener('resize', onPointerMove); doc.documentElement.classList.remove('lca-selecting'); outline.remove(); caption.remove(); cursorStyle.remove(); } };
    return true;
  })()`;
}

ipcMain.handle("preview:selection-mode", async (_event, enabled) => {
  if (!window || window.isDestroyed() || !localUrl)
    throw new Error("A prévia local ainda não está pronta para selecionar elementos.");
  const origin = new URL(localUrl).origin;
  const frames = window.webContents.mainFrame.framesInSubtree;
  const frame = frames.find((item) => {
    try {
      return new URL(item.url).origin === origin;
    } catch {
      return false;
    }
  });
  if (!frame)
    throw new Error("Não foi possível localizar o quadro da prévia para ativar o seletor.");
  await frame.executeJavaScript(previewSelectorScript(Boolean(enabled)));
  return true;
});

async function installPreviewDependencies(root, manifest, runId) {
  const hasDependencies =
    Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.optionalDependencies,
    }).length > 0;
  if (!hasDependencies) return;
  const dependencyFiles = [
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
  ];
  const dependencyHash = crypto.createHash("sha256");
  for (const filename of dependencyFiles) {
    try {
      dependencyHash.update(filename).update(await fs.readFile(path.join(root, filename)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const fingerprint = `${process.platform}-${process.arch}-${dependencyHash.digest("hex")}`;
  const metadata = await readWorkspaceMetadata(root);
  try {
    await fs.access(path.join(root, "node_modules"));
    if (metadata.dependencyFingerprint === fingerprint) {
      send("preview:status", {
        state: "prepared",
        message: "Dependências locais reutilizadas; o projeto está pronto para prévia.",
      });
      return;
    }
  } catch {}
  const windows = process.platform === "win32";
  const hasBunLock =
    require("node:fs").existsSync(path.join(root, "bun.lock")) ||
    require("node:fs").existsSync(path.join(root, "bun.lockb"));
  const bunCommand = windows ? "bun.cmd" : "bun";
  const bunCheck = hasBunLock
    ? spawnSync(bunCommand, ["--version"], {
        cwd: root,
        windowsHide: true,
        shell: windows,
        stdio: "ignore",
        timeout: 5000,
      })
    : null;
  const useBun = bunCheck?.status === 0;
  const command = useBun ? bunCommand : windows ? "npm.cmd" : "npm";
  send("preview:status", {
    state: "installing",
    message: `Preparando dependências ${useBun ? "com Bun" : "com npm"} antes da prévia…`,
  });
  const installArgs = useBun ? ["install", "--frozen-lockfile"] : awaitInstallArgs(manifest, root);
  const attempts = [{ command, args: installArgs, label: useBun ? "Bun" : "npm" }];
  if (!useBun && installArgs[0] === "ci")
    attempts.push({
      command,
      args: ["install", "--no-audit", "--no-fund", "--no-progress", "--package-lock=false"],
      label: "npm (alternativo, sem alterar o lockfile)",
    });
  let installOutput = "";
  let lastFailure;
  for (const attempt of attempts) {
    if (runId !== previewRunId) throw new Error("Preparação cancelada.");
    send("preview:output", `\n> ${attempt.label} ${attempt.args.join(" ")}\n`);
    const result = await new Promise((resolve) => {
      const child = spawn(attempt.command, attempt.args, {
        cwd: root,
        windowsHide: true,
        shell: process.platform === "win32",
        env: { ...process.env, BROWSER: "none", CI: "true", FORCE_COLOR: "0" },
      });
      let output = "";
      const append = (chunk) => {
        const text = chunk.toString();
        output = `${output}${text}`.slice(-8000);
        installOutput = `${installOutput}${text}`.slice(-12000);
        send("preview:output", text);
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.once("error", (error) => resolve({ code: null, signal: null, error, output }));
      child.once("close", (code, signal) => resolve({ code, signal, error: null, output }));
    });
    if (!result.error && result.code === 0) {
      lastFailure = null;
      break;
    }
    const numericCode = Number.isInteger(result.code) ? result.code >>> 0 : null;
    const codeLabel =
      numericCode === null
        ? result.signal
          ? `sinal ${result.signal}`
          : result.error?.message || "processo não iniciado"
        : `${numericCode}${numericCode > 0x7fffffff ? ` (0x${numericCode.toString(16).toUpperCase()})` : ""}`;
    lastFailure = new Error(
      `A instalação com ${attempt.label} terminou com erro (${codeLabel}).\n${result.output || installOutput}`.trim(),
    );
  }
  if (lastFailure) throw lastFailure;
  if (runId !== previewRunId) throw new Error("Preparação cancelada.");
  await writeWorkspaceMetadata(root, { ...metadata, dependencyFingerprint: fingerprint });
}

function awaitInstallArgs(manifest, root) {
  if (require("node:fs").existsSync(path.join(root, "package-lock.json")))
    return ["ci", "--no-audit", "--no-fund"];
  return ["install", "--no-audit", "--no-fund"];
}

function safeVerificationEnv() {
  const env = {};
  for (const key of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, CI: "true", BROWSER: "none", FORCE_COLOR: "0" };
}

async function runProjectCheck(root, name) {
  const windows = process.platform === "win32";
  const command = windows ? "npm.cmd" : "npm";
  return await new Promise((resolve) => {
    let output = "";
    let settled = false;
    const child = spawn(command, ["run", name], {
      cwd: root,
      windowsHide: true,
      shell: windows,
      env: safeVerificationEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const collect = (chunk) => {
      output = (output + chunk.toString().replace(/\u001b\[[0-9;]*m/g, "")).slice(-12000);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) =>
      finish({ passed: false, output: `${output}\n${error.message}`.trim() }),
    );
    child.once("exit", (code) =>
      finish({
        passed: code === 0,
        output: output.trim() || `Processo encerrado com código ${code}.`,
      }),
    );
    const timer = setTimeout(() => {
      if (windows && child.pid)
        spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
      else child.kill("SIGTERM");
      finish({
        passed: false,
        output: `${output}\nVerificação interrompida após 180 segundos.`.trim(),
      });
    }, 180000);
  });
}

async function runEslintFiles(root, files) {
  const eslintEntry = path.join(root, "node_modules", "eslint", "bin", "eslint.js");
  try {
    await fs.access(eslintEntry);
  } catch {
    return { ok: false, error: "ESLint não está instalado na cópia temporária." };
  }
  if (!files.length) return { ok: true, diagnostics: [] };
  return await new Promise((resolve) => {
    let output = "";
    let errorOutput = "";
    let settled = false;
    const child = spawn(process.execPath, [eslintEntry, "--format", "json", ...files], {
      cwd: root,
      windowsHide: true,
      env: safeVerificationEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on("data", (chunk) => {
      output = (output + chunk.toString()).slice(-4000000);
    });
    child.stderr.on("data", (chunk) => {
      errorOutput = (errorOutput + chunk.toString()).slice(-12000);
    });
    child.once("error", (error) => finish({ ok: false, error: error.message }));
    child.once("exit", (code) => {
      try {
        const diagnostics = JSON.parse(output || "[]").flatMap((result) =>
          (result.messages || [])
            .filter((message) => message.severity === 2)
            .map((message) => ({
              path: path.relative(root, result.filePath).replace(/\\/g, "/"),
              ruleId: message.ruleId || "eslint",
              message: message.message,
            })),
        );
        finish({ ok: true, diagnostics, code });
      } catch {
        finish({
          ok: false,
          error: `${errorOutput}\n${output}`.trim() || `ESLint encerrou com código ${code}.`,
        });
      }
    });
    const timer = setTimeout(() => {
      if (process.platform === "win32" && child.pid)
        spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
      else child.kill("SIGTERM");
      finish({ ok: false, error: "ESLint excedeu o limite de 120 segundos." });
    }, 120000);
  });
}

async function runChangedFileLint(root, changes, originals) {
  const lintable = changes.filter(
    (change) => change.encoding !== "base64" && /\.(?:[cm]?[jt]sx?)$/i.test(change.path),
  );
  if (!lintable.length)
    return {
      passed: true,
      output: "Nenhum arquivo JavaScript ou TypeScript alterado para lint direcionado.",
    };
  const proposed = new Map();
  for (const relative of originals.keys()) {
    const destination = path.resolve(root, relative);
    try {
      proposed.set(relative, await fs.readFile(destination));
    } catch (error) {
      if (error.code === "ENOENT") proposed.set(relative, null);
      else throw error;
    }
  }
  try {
    for (const [relative, content] of originals) {
      const destination = path.resolve(root, relative);
      if (content) {
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content);
      } else await fs.rm(destination, { force: true });
    }
    const baselinePaths = [];
    for (const change of lintable) {
      const relative = path.normalize(change.path);
      if (originals.get(relative)) baselinePaths.push(relative);
    }
    const baseline = await runEslintFiles(root, baselinePaths);
    for (const [relative, content] of proposed) {
      const destination = path.resolve(root, relative);
      if (content) {
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content);
      } else await fs.rm(destination, { force: true });
    }
    if (!baseline.ok)
      return {
        passed: false,
        output: `Não foi possível comparar o lint anterior com o atualizado: ${baseline.error}`,
      };
    const candidatePaths = lintable
      .filter((change) => proposed.get(path.normalize(change.path)))
      .map((change) => path.normalize(change.path));
    const candidate = await runEslintFiles(root, candidatePaths);
    if (!candidate.ok)
      return {
        passed: false,
        output: `Não foi possível executar o lint direcionado: ${candidate.error}`,
      };
    const inherited = new Map();
    for (const diagnostic of baseline.diagnostics) {
      const key = `${diagnostic.path}\0${diagnostic.ruleId}\0${diagnostic.message}`;
      inherited.set(key, (inherited.get(key) || 0) + 1);
    }
    const newErrors = [];
    for (const diagnostic of candidate.diagnostics) {
      const key = `${diagnostic.path}\0${diagnostic.ruleId}\0${diagnostic.message}`;
      const count = inherited.get(key) || 0;
      if (count) inherited.set(key, count - 1);
      else newErrors.push(diagnostic);
    }
    const existingCount = candidate.diagnostics.length - newErrors.length;
    const output = newErrors.length
      ? `ESLint encontrou ${newErrors.length} erro(s) novo(s) nos arquivos alterados:\n${newErrors.map((item) => `${item.path}: ${item.ruleId}: ${item.message}`).join("\n")}`
      : `Lint aprovado nos arquivos alterados. ${existingCount ? `${existingCount} erro(s) já existiam na versão original e foram desconsiderados.` : "Nenhum erro."}`;
    return { passed: newErrors.length === 0, output };
  } finally {
    for (const [relative, content] of proposed) {
      const destination = path.resolve(root, relative);
      if (content) {
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content);
      } else await fs.rm(destination, { force: true });
    }
  }
}

ipcMain.handle("project:verify-changes", async (_event, input) => {
  const repo = String(input?.repo || "");
  const branch = String(input?.branch || "");
  const base = String(input?.base || "");
  const changes = Array.isArray(input?.changes) ? input.changes : [];
  if (
    !preparedWorkspace ||
    preparedWorkspace.repo !== repo ||
    preparedWorkspace.branch !== branch ||
    preparedWorkspace.base !== base
  )
    throw new Error(
      "A cópia local não corresponde à revisão desta proposta. Reconecte o repositório e tente novamente.",
    );
  if (!changes.length) return { status: "skipped", checks: [], verifiedAt: Date.now() };
  const root = await fs.mkdtemp(path.join(PREVIEW_WORKSPACES, "lovable-chat-verify-"));
  const checks = [];
  const originals = new Map();
  send("verification:status", { message: "Preparando cópia isolada para validar as alterações…" });
  try {
    await fs.cp(preparedWorkspace.root, root, {
      recursive: true,
      filter: (source) =>
        !source
          .split(path.sep)
          .some((part) =>
            ["node_modules", ".git", "dist", ".next", ".output", ".turbo", ".cache"].includes(part),
          ),
    });
    const dependencies = path.join(preparedWorkspace.root, "node_modules");
    try {
      await fs.access(dependencies);
      await fs.symlink(
        dependencies,
        path.join(root, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {}
    for (const change of changes) {
      const relative = path.normalize(String(change?.path || ""));
      if (
        !relative ||
        path.isAbsolute(relative) ||
        relative.split(path.sep).some((part) => part === ".." || part === ".git")
      )
        throw new Error("A proposta contém um caminho inválido para validação.");
      const destination = path.resolve(root, relative);
      if (!destination.startsWith(root + path.sep))
        throw new Error("A proposta tenta sair da cópia temporária de validação.");
      let original = null;
      try {
        original = await fs.readFile(destination);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      originals.set(relative, original);
      if (change.operation === "delete") await fs.rm(destination, { force: true });
      else {
        const content =
          change.encoding === "base64"
            ? Buffer.from(String(change.content || ""), "base64")
            : Buffer.from(String(change.content ?? ""), "utf8");
        if (content.byteLength > MAX_FILE_BYTES)
          throw new Error(`Arquivo grande demais para validar: ${change.path}`);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content);
      }
    }
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    } catch {
      return {
        status: "skipped",
        checks: [
          {
            name: "Scripts do projeto",
            status: "skipped",
            output: "Não existe package.json válido para descobrir verificações.",
          },
        ],
        verifiedAt: Date.now(),
      };
    }
    const scripts = manifest.scripts || {};
    const names = ["test", "typecheck", "lint", "build"].filter(
      (name) => typeof scripts[name] === "string",
    );
    if (!names.length)
      return {
        status: "skipped",
        checks: [
          {
            name: "Scripts do projeto",
            status: "skipped",
            output: "O projeto não define scripts test, typecheck, lint ou build.",
          },
        ],
        verifiedAt: Date.now(),
      };
    for (const name of names) {
      send("verification:status", { message: `Validando alterações: ${name}…` });
      const result =
        name === "lint" && /\beslint\b/i.test(String(scripts[name]))
          ? await runChangedFileLint(root, changes, originals)
          : await runProjectCheck(root, name);
      checks.push({
        name:
          name === "lint" && /\beslint\b/i.test(String(scripts[name]))
            ? "lint · arquivos alterados"
            : name,
        status: result.passed ? "passed" : "failed",
        output: result.output,
      });
    }
    return {
      status: checks.some((check) => check.status === "failed") ? "failed" : "passed",
      checks,
      verifiedAt: Date.now(),
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    send("verification:status", { message: "Validação das alterações concluída." });
  }
});

ipcMain.handle("preview:start", async (_event, input) => {
  const repo = String(input?.repo || "");
  const branch = String(input?.branch || "");
  const base = String(input?.base || "");
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    !branch ||
    branch.includes("\0") ||
    !/^[0-9a-f]{40}$/i.test(base)
  )
    throw new Error("Selecione um projeto e uma revisão válida antes de visualizar.");
  const sameWorkspace =
    preparedWorkspace?.repo === repo &&
    preparedWorkspace?.branch === branch &&
    preparedWorkspace?.base === base;
  if ((projectProcess || staticPreviewServer) && !sameWorkspace)
    await stopProject({ notify: false });
  if (repositoryPreparation?.key === `${repo}@${branch}`) await repositoryPreparation.promise;
  if (
    !preparedWorkspace ||
    preparedWorkspace.repo !== repo ||
    preparedWorkspace.branch !== branch ||
    preparedWorkspace.base !== base
  ) {
    selectedRepo = { full_name: repo, default_branch: branch, base, changes: [] };
    const runId = ++previewRunId;
    preparedWorkspace = undefined;
    const downloaded = await downloadRepoToWorkspace(runId, { allowUnrunnable: true });
    preparedWorkspace = { ...downloaded, repo, branch, base };
  }
  selectedRepo = {
    full_name: repo,
    default_branch: branch,
    base,
    changes: Array.isArray(input.changes) ? input.changes : [],
  };
  const root = preparedWorkspace.root;
  let manifest = null;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  } catch {}
  const hasDevScript = typeof manifest?.scripts?.dev === "string" && manifest.scripts.dev.trim();
  const hasStaticPage = await hasStaticIndex(root);
  if (!hasDevScript && !hasStaticPage)
    throw new Error(
      "A prévia precisa de um package.json com script dev ou de um index.html estático. Peça ao chat para concluir a estrutura do projeto.",
    );
  const runId = previewRunId;
  if (hasDevScript) await installPreviewDependencies(root, manifest, runId);
  preparedWorkspace.manifest = hasDevScript ? manifest : null;
  preparedWorkspace.dependencyError = "";
  clonePath = root;
  if (hasDevScript) {
    if (!projectProcess) startLocalServer(root, manifest);
    else if (localUrl) setTimeout(() => send("preview:reload"), 150);
    return { message: "Projeto pronto. Iniciando o servidor de desenvolvimento…" };
  }
  if (!staticPreviewServer) startStaticPreviewServer(root, runId);
  else if (localUrl) setTimeout(() => send("preview:reload"), 150);
  return { message: "Página HTML pronta. Abrindo a prévia local…" };
});
ipcMain.handle("preview:update", (_event, input) => {
  const operation = previewUpdateQueue.then(async () => {
    const repo = String(input?.repo || "");
    const branch = String(input?.branch || "");
    const base = String(input?.base || "");
    if (
      (!projectProcess && !staticPreviewServer) ||
      !localUrl ||
      !preparedWorkspace ||
      preparedWorkspace.repo !== repo ||
      preparedWorkspace.branch !== branch ||
      preparedWorkspace.base !== base ||
      clonePath !== preparedWorkspace.root
    ) {
      throw new Error("A prévia local ainda não está pronta para receber alterações.");
    }
    const changes = Array.isArray(input?.changes) ? input.changes : [];
    selectedRepo = { full_name: repo, default_branch: branch, base, changes };
    setTimeout(() => send("preview:reload"), 150);
    const message = "Prévia atualizada com as alterações mais recentes.";
    send("preview:status", { state: "running", message });
    return { message };
  });
  previewUpdateQueue = operation.catch(() => {});
  return operation;
});
ipcMain.handle("preview:stop", async () => {
  await stopProject();
  return true;
});
ipcMain.handle("preview:open", async () => {
  if (!localUrl || !/^http:\/\/(?:localhost|127\.0\.0\.1):\d+/.test(localUrl))
    throw new Error("A prévia local ainda não está pronta.");
  if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close();
  previewWindow = new BrowserWindow({
    width: 1360,
    height: 920,
    title: `Prévia · ${selectedRepo?.full_name || "projeto"}`,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  previewWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
  await previewWindow.loadURL(localUrl);
  previewWindow.on("closed", () => {
    previewWindow = null;
  });
  return true;
});

async function stopProject({ notify = true } = {}) {
  if (projectProcess) {
    const child = projectProcess;
    projectProcess = null;
    if (process.platform === "win32" && child.pid)
      await new Promise((resolve) => {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
        const timeout = setTimeout(resolve, 4000);
        killer.once("close", () => {
          clearTimeout(timeout);
          resolve();
        });
        killer.once("error", () => {
          clearTimeout(timeout);
          resolve();
        });
      });
    else
      await new Promise((resolve) => {
        const timeout = setTimeout(resolve, 3000);
        child.once("exit", () => {
          clearTimeout(timeout);
          resolve();
        });
        child.kill("SIGTERM");
      });
  }
  if (staticPreviewServer) {
    const server = staticPreviewServer;
    staticPreviewServer = null;
    await new Promise((resolve) => server.close(() => resolve()));
  }
  previewRunId += 1;
  localUrl = "";
  if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close();
  previewWindow = null;
  clonePath = "";
  if (notify)
    send("preview:status", {
      state: "stopped",
      message: "Prévia encerrada. O projeto preparado fica pronto para a próxima visualização.",
    });
}

app.whenReady().then(async () => {
  await loadProjectsRoot();
  ghToken = await readStoredToken();
  createWindow();
});
app.on("before-quit", () => {
  for (const server of codexServers.values()) server.stop();
});
app.on("window-all-closed", () => {
  void stopProject();
  if (process.platform !== "darwin") app.quit();
});
