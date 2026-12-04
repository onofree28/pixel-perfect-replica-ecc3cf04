const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_MODEL = "gpt-6-luna";

/** @typedef {import('../src/extension/codexProtocol').JsonRpcRequest} JsonRpcRequest */
/** @typedef {import('../src/extension/codexProtocol').JsonRpcNotification} JsonRpcNotification */
/** @typedef {import('../src/extension/codexProtocol').JsonRpcResponse} JsonRpcResponse */
/** @typedef {import('../src/extension/codexProtocol').CodexAppEvent} CodexAppEvent */

class CodexAppServer {
  constructor({ emit, openExternal, getProjectPath, version = "0.2.7", codexHome }) {
    this.emit = emit;
    this.openExternal = openExternal;
    this.getProjectPath = getProjectPath;
    this.version = version;
    this.codexHome = codexHome;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.serverRequests = new Set();
    this.buffer = "";
    this.stderr = "";
    this.ready = false;
    this.loginWaiters = new Map();
  }

  findBinary() {
    const windows = process.platform === "win32";
    if (windows && process.env.LOCALAPPDATA) {
      const managedInstall = path.join(
        process.env.LOCALAPPDATA,
        "Programs",
        "OpenAI",
        "Codex",
        "bin",
        "codex.exe",
      );
      if (fs.existsSync(managedInstall)) return managedInstall;
    }
    if (windows && process.env.APPDATA) {
      const npmInstall = path.join(process.env.APPDATA, "npm", "codex.cmd");
      if (fs.existsSync(npmInstall)) return npmInstall;
    }
    const result = spawnSync(windows ? "where.exe" : "which", ["codex"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const candidates =
      result.status === 0
        ? result.stdout
            .split(/\r?\n/)
            .map((value) => value.trim())
            .filter(Boolean)
        : [];
    const binary = windows
      ? candidates.find((value) => value.toLowerCase().endsWith(".exe")) ||
        candidates.find((value) => /\.(cmd|bat)$/i.test(value))
      : candidates[0];
    if (!binary)
      throw new Error(
        windows
          ? "Codex CLI não encontrado. Use ‘Instalar e conectar Codex’ para preparar automaticamente."
          : "Codex CLI não encontrado no PATH. Instale o Codex CLI da OpenAI e reinicie o Lovable Chat Assistant Desktop.",
      );
    return binary;
  }

  async install() {
    if (process.platform !== "win32")
      throw new Error("A instalação automática está disponível para Windows neste instalador.");
    if (this.installing) return this.installing;
    this.installing = (async () => {
      this.emit({
        method: "codex/installProgress",
        params: { message: "Baixando e instalando o Codex CLI oficial da OpenAI…" },
      });
      const command =
        "$ErrorActionPreference='Stop'; $env:CODEX_NON_INTERACTIVE='1'; try { Invoke-RestMethod -Uri 'https://chatgpt.com/codex/install.ps1' | Invoke-Expression; if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE } } catch { [Console]::Error.WriteLine($_); exit 1 }";
      const child = spawn(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          command,
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      const forward = (chunk) => {
        const text = String(chunk);
        output = (output + text).slice(-12000);
        for (const line of text.split(/\r?\n/).filter(Boolean))
          this.emit({
            method: "codex/installProgress",
            params: { message: line.slice(0, 600) },
          });
      };
      child.stdout.setEncoding("utf8").on("data", forward);
      child.stderr.setEncoding("utf8").on("data", forward);
      const exitCode = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => resolve(code));
      });
      if (exitCode !== 0)
        throw new Error(
          `A instalação do Codex CLI não foi concluída.${output.trim() ? `\n${output.trim().slice(-2000)}` : " Verifique sua conexão e tente novamente."}`,
        );
      let binary;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        try {
          binary = this.findBinary();
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      if (!binary)
        throw new Error("Instalador terminou, mas o executável Codex não foi localizado.");
      await this.start();
      this.emit({
        method: "codex/installProgress",
        params: { message: "Codex instalado e comunicação JSON-RPC verificada." },
      });
      return { binary };
    })().finally(() => {
      this.installing = null;
    });
    return this.installing;
  }

  async start() {
    if (this.child && this.ready) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const binary = this.findBinary();
      this.child = spawn(binary, ["app-server", "--listen", "stdio://"], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(binary),
        env: this.codexHome ? { ...process.env, CODEX_HOME: this.codexHome } : process.env,
      });
      this.child.stdout.setEncoding("utf8");
      this.child.stdout.on("data", (chunk) => this.readStdout(chunk));
      this.child.stderr.setEncoding("utf8");
      this.child.stderr.on("data", (chunk) => {
        this.stderr = (this.stderr + chunk).slice(-8000);
      });
      this.child.once("error", (error) =>
        this.failAll(new Error(`Não foi possível iniciar o Codex App Server: ${error.message}`)),
      );
      this.child.once("exit", (code, signal) => {
        const detail = this.stderr.trim().split(/\r?\n/).slice(-4).join("\n");
        this.failAll(
          new Error(
            `Codex App Server encerrou (código ${code ?? signal ?? "desconhecido"}).${detail ? `\n${detail}` : ""}`,
          ),
        );
        this.child = null;
        this.ready = false;
      });
      await this.request("initialize", {
        clientInfo: {
          name: "lovable_chat_assistant",
          title: "Lovable Chat Assistant Desktop",
          version: this.version,
        },
      });
      this.notify("initialized");
      this.ready = true;
      this.emit({ method: "codex/ready", params: { model: DEFAULT_MODEL } });
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  readStdout(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.emit({
          method: "codex/protocolError",
          params: { message: "Resposta JSON inválida do Codex App Server." },
        });
        continue;
      }
      if (
        message.id !== undefined &&
        (message.result !== undefined || message.error !== undefined)
      ) {
        const pending = this.pending.get(String(message.id));
        if (!pending) continue;
        this.pending.delete(String(message.id));
        clearTimeout(pending.timer);
        if (message.error) pending.reject(this.rpcError(message.error));
        else pending.resolve(message.result);
        continue;
      }
      if (message.id !== undefined && message.method) {
        this.handleServerRequest(message).catch((error) =>
          this.write({ id: message.id, error: { code: -32603, message: error.message } }),
        );
        continue;
      }
      if (message.method) {
        this.handleNotification(message);
        this.emit({ method: message.method, params: message.params || {} });
      }
    }
  }

  handleNotification(message) {
    if (message.method === "account/login/completed") {
      const value = message.params || {};
      const waiter = this.loginWaiters.get(value.loginId);
      if (waiter) {
        this.loginWaiters.delete(value.loginId);
        value.success
          ? waiter.resolve(value)
          : waiter.reject(new Error(value.error || "Login do ChatGPT não concluído."));
      }
    }
    if (message.method === "error") {
      const error = message.params?.error || {};
      const codexErrorInfo =
        typeof error.codexErrorInfo === "string"
          ? error.codexErrorInfo
          : JSON.stringify(error.codexErrorInfo || "");
      if (
        /UsageLimitExceeded|usage limit|rate.?limit|quota/i.test(
          `${codexErrorInfo} ${error.message || ""}`,
        )
      ) {
        message.params.error.message = `${error.message || "A cota do plano ChatGPT foi atingida."} Confira os resets da janela atual e semanal na aba Codex; aguarde a renovação ou configure OPENAI_API_KEY (uso da API pode ser cobrado separadamente).`;
      }
    }
    if (message.method === "turn/completed") {
      const params = message.params || {};
      const threadId = params.threadId || params.turn?.threadId;
      const waiter = threadId ? this.turnWaiters?.get(threadId) : null;
      if (waiter) {
        clearTimeout(waiter.timer);
        this.turnWaiters.delete(threadId);
        waiter.resolve({ turn: params.turn || {}, text: waiter.text });
      }
    } else if (message.method === "item/agentMessage/delta") {
      const params = message.params || {};
      const waiter = params.threadId ? this.turnWaiters?.get(params.threadId) : null;
      if (waiter) waiter.text += String(params.delta || "");
    } else if (message.method === "item/completed") {
      const params = message.params || {};
      const item = params.item || {};
      const waiter = params.threadId ? this.turnWaiters?.get(params.threadId) : null;
      if (waiter && item.type === "agentMessage" && !waiter.text)
        waiter.text = String(item.text || "");
    }
  }

  async handleServerRequest(message) {
    if (
      !["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(
        message.method,
      )
    ) {
      this.write({
        id: message.id,
        error: { code: -32601, message: "Solicitação do servidor não suportada pelo cliente." },
      });
      return;
    }
    const requestId = String(message.id);
    this.serverRequests.add(requestId);
    this.emit({ method: message.method, requestId, params: message.params || {} });
    const timeout = setTimeout(
      () => {
        if (!this.serverRequests.delete(requestId)) return;
        this.write({ id: message.id, result: { decision: "decline" } });
        this.emit({ method: "codex/approvalExpired", params: { requestId } });
      },
      5 * 60 * 1000,
    );
    this.approvalTimers ||= new Map();
    this.approvalTimers.set(requestId, timeout);
  }

  respondApproval(requestId, decision) {
    const id = String(requestId);
    if (!this.serverRequests.delete(id))
      throw new Error("Esta aprovação já expirou ou foi respondida.");
    clearTimeout(this.approvalTimers?.get(id));
    this.approvalTimers?.delete(id);
    if (!["accept", "decline", "cancel"].includes(decision))
      throw new Error("Decisão de aprovação inválida.");
    this.write({ id: Number.isNaN(Number(id)) ? id : Number(id), result: { decision } });
    return true;
  }

  async login() {
    await this.start();
    const response = await this.request("account/login/start", { type: "chatgpt" });
    if (!response?.loginId || !response?.authUrl)
      throw new Error("O Codex não retornou os dados necessários para iniciar o login ChatGPT.");
    const completed = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.loginWaiters.delete(response.loginId);
          reject(new Error("O login ChatGPT expirou. Tente novamente."));
        },
        5 * 60 * 1000,
      );
      this.loginWaiters.set(response.loginId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    await this.openExternal(response.authUrl);
    this.emit({ method: "codex/loginStarted", params: { loginId: response.loginId } });
    return completed;
  }

  async account() {
    await this.start();
    return this.request("account/read", { refreshToken: false });
  }
  async rateLimits() {
    await this.start();
    return this.request("account/rateLimits/read");
  }

  async startThread({ repo, branch, model = DEFAULT_MODEL, readOnly = false }) {
    await this.start();
    const account = await this.account();
    if (!["chatgpt", "apiKey"].includes(account?.account?.type))
      throw new Error(
        "Entre com sua conta ChatGPT ou configure OPENAI_API_KEY no Codex CLI antes de iniciar uma conversa.",
      );
    const cwd = await this.getProjectPath(repo, branch);
    const result = await this.request("thread/start", {
      cwd,
      model,
      approvalPolicy: readOnly ? "never" : "on-request",
      sandbox: readOnly ? "read-only" : "workspaceWrite",
      personality: "pragmatic",
    });
    return { threadId: result?.thread?.id, cwd, model };
  }

  async runPrompt({ threadId, prompt }) {
    if (!threadId || !String(prompt || "").trim())
      throw new Error("Escolha a conversa e escreva uma solicitação.");
    await this.start();
    if (!this.turnWaiters) this.turnWaiters = new Map();
    if (this.turnWaiters.has(threadId))
      throw new Error("Já existe uma solicitação Codex em andamento.");
    const completed = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.turnWaiters.delete(threadId);
          reject(new Error("O Codex demorou demais para concluir. Tente novamente."));
        },
        10 * 60 * 1000,
      );
      this.turnWaiters.set(threadId, { resolve, reject, timer, text: "" });
    });
    try {
      await this.request("turn/start", {
        threadId,
        input: [{ type: "text", text: String(prompt).slice(0, 30000) }],
      });
      const result = await completed;
      const turnError = result.turn?.error;
      const detail = typeof turnError === "string" ? turnError : turnError?.message;
      if (result.turn?.status === "failed" || detail) {
        const message = String(detail || "O Codex não concluiu este pedido.");
        if (/usage.?limit|rate.?limit|quota|UsageLimitExceeded/i.test(message))
          throw new Error(
            `A cota do plano ChatGPT foi atingida. ${message} Troque de conta para continuar ou aguarde a renovação.`,
          );
        throw new Error(message);
      }
      return result;
    } catch (error) {
      const waiter = this.turnWaiters.get(threadId);
      if (waiter) clearTimeout(waiter.timer);
      this.turnWaiters.delete(threadId);
      throw error;
    }
  }

  async sendPrompt({ threadId, prompt }) {
    if (!threadId || !String(prompt || "").trim())
      throw new Error("Escolha a conversa e escreva uma solicitação.");
    await this.start();
    return this.request("turn/start", {
      threadId,
      input: [{ type: "text", text: String(prompt).slice(0, 30000) }],
    });
  }

  async request(method, params) {
    if (!this.child || this.child.killed || !this.child.stdin.writable)
      throw new Error("O Codex App Server não está iniciado.");
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Tempo esgotado aguardando ${method}.`));
      }, 30000);
      this.pending.set(String(id), { resolve, reject, timer });
    });
    this.write({ id, method, ...(params === undefined ? {} : { params }) });
    return promise;
  }

  notify(method, params) {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }
  write(message) {
    if (!this.child?.stdin?.writable)
      throw new Error("A conexão do Codex App Server foi encerrada.");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  rpcError(error) {
    const message = error?.message || "Erro RPC sem detalhes.";
    const detail = JSON.stringify(error?.data || "");
    if (/usage.?limit|rate.?limit|quota|UsageLimitExceeded/i.test(`${message} ${detail}`))
      return new Error(
        `${message} Consulte os limites da conta ChatGPT e aguarde o reset, ou configure OPENAI_API_KEY (a API pode ser cobrada separadamente).`,
      );
    return new Error(`Codex App Server: ${message}`);
  }
  failAll(error) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
    for (const [id, waiter] of this.loginWaiters) {
      waiter.reject(error);
      this.loginWaiters.delete(id);
    }
    for (const [id, waiter] of this.turnWaiters || []) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.turnWaiters.delete(id);
    }
  }
  stop() {
    this.ready = false;
    this.failAll(new Error("Codex App Server encerrado."));
    for (const timer of this.approvalTimers?.values() || []) clearTimeout(timer);
    this.approvalTimers?.clear();
    this.serverRequests.clear();
    if (this.child && !this.child.killed) this.child.kill();
    this.child = null;
  }
}

module.exports = { CodexAppServer, DEFAULT_MODEL };
