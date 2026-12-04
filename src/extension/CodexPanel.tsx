import { useEffect, useRef, useState } from "react";
import { Check, Loader2, RefreshCw, Send, ShieldCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { inDesktop } from "./desktopRuntime";
import type { Settings, CodexAccountProfile } from "./types";

type ChatLine = { id: string; role: "user" | "assistant" | "activity"; text: string };
type Approval = { requestId: string | number; method: string; params: Record<string, unknown> };
type Limits = Record<string, unknown>;

function formatReset(value: unknown) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toLocaleString() : null;
}

function limitSummary(rateLimits: Limits | null) {
  if (!rateLimits) return null;
  const entries = Object.entries(rateLimits).filter(
    ([, value]) => value && typeof value === "object",
  ) as [string, Record<string, unknown>][];
  if (!entries.length) return null;
  return entries
    .map(([name, limit]) => {
      const percent = Number(limit["usedPercent"]);
      const reset = formatReset(limit["resetsAt"]);
      return `${name === "primary" ? "Janela atual" : name === "secondary" ? "Limite semanal" : name}: ${Number.isFinite(percent) ? `${percent}% usado` : "uso consultado"}${reset ? ` · renova em ${reset}` : ""}`;
    })
    .join(" | ");
}

export function CodexPanel({
  repo,
  branch,
  settings,
  onSettingsChange,
}: {
  repo: string;
  branch: string;
  settings: Settings;
  onSettingsChange: (value: Settings) => void;
}) {
  const [account, setAccount] = useState<{
    type?: string;
    email?: string;
    planType?: string;
  } | null>(null);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [models, setModels] = useState<{ id: string; displayName?: string; isDefault?: boolean }[]>(
    [],
  );
  const [model, setModel] = useState("gpt-6-luna");
  const authenticated = account?.type === "chatgpt" || account?.type === "apiKey";
  const [threadId, setThreadId] = useState("");
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const profileId = settings.activeCodexAccountId || "default";
  const messagesEnd = useRef<HTMLDivElement>(null);
  const desktop = inDesktop();

  async function refresh(accountId = profileId) {
    if (!desktop) return;
    setBusy(true);
    setError("");
    try {
      const result = await window.desktopApp!.codexStatus({ accountId });
      setAccount(result.account);
      setLimits(result.rateLimits);
      setModels(result.models);
      if (result.defaultModel) setModel((current) => current || result.defaultModel);
      if (result.modelError)
        setStatus(`A lista de modelos não ficou disponível: ${result.modelError}`);
      else setStatus("Codex CLI conectado.");
      if (result.account && !settings.codexAccounts?.some((item) => item.id === accountId))
        updateAccountList(accountId, result.account);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Não foi possível iniciar o Codex App Server.",
      );
    } finally {
      setBusy(false);
    }
  }

  function updateAccountList(id: string, value: { email?: string; planType?: string }) {
    const current = settings.codexAccounts ?? [];
    const profile: CodexAccountProfile = {
      id,
      ...(value.email ? { email: value.email } : {}),
      ...(value.planType ? { planType: value.planType } : {}),
      label: value.email || `Conta ${current.length + 1}`,
    };
    onSettingsChange({
      ...settings,
      codexAccounts: [...current.filter((item) => item.id !== id), profile],
      activeCodexAccountId: id,
    });
  }

  useEffect(() => {
    if (!desktop) return;
    void refresh();
    return window.desktopApp!.onCodexEvent((event) => {
      const params = event.params || {};
      if (event.accountId && event.accountId !== profileId) return;
      if (event.method === "codex/installProgress") {
        setStatus(String(params["message"] || "Preparando Codex…"));
      } else if (event.method === "item/agentMessage/delta") {
        const delta = String(params["delta"] || "");
        setLines((current) => {
          const last = current[current.length - 1];
          if (last?.role === "assistant")
            return [...current.slice(0, -1), { ...last, text: last.text + delta }];
          return [
            ...current,
            { id: String(params["itemId"] || crypto.randomUUID()), role: "assistant", text: delta },
          ];
        });
      } else if (event.method === "item/started") {
        const item = params["item"] as Record<string, unknown> | undefined;
        if (item && ["commandExecution", "fileChange"].includes(String(item["type"]))) {
          const label =
            item["type"] === "commandExecution"
              ? `Preparando comando: ${String(item["command"] || "execução")}`
              : "Preparando alteração de arquivos";
          setLines((current) => [
            ...current,
            { id: crypto.randomUUID(), role: "activity", text: label },
          ]);
        }
      } else if (
        event.method === "item/commandExecution/requestApproval" ||
        event.method === "item/fileChange/requestApproval"
      ) {
        if (event.requestId !== undefined)
          setApprovals((current) => [
            ...current,
            { requestId: event.requestId!, method: event.method, params },
          ]);
      } else if (event.method === "codex/approvalExpired") {
        setApprovals((current) =>
          current.filter((item) => String(item.requestId) !== String(params["requestId"])),
        );
        setStatus("Uma aprovação expirou e foi negada automaticamente.");
      } else if (event.method === "turn/completed") {
        setBusy(false);
        const turn = params["turn"] as Record<string, unknown> | undefined;
        const turnError = turn?.["error"] as Record<string, unknown> | undefined;
        if (turn?.["status"] === "failed" || turnError)
          setError(String(turnError?.["message"] || "O Codex não conseguiu concluir este turno."));
      } else if (event.method === "account/updated") {
        void refresh();
      } else if (event.method === "error") {
        const details = params["error"] as Record<string, unknown> | undefined;
        if (details?.["message"]) {
          setError(String(details["message"]));
          if (/usage.?limit|rate.?limit|quota/i.test(String(details["message"]))) void refresh();
        }
      }
    });
  }, [desktop, profileId]);

  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ behavior: "smooth" });
  }, [lines, approvals]);

  async function login(accountId = profileId) {
    setBusy(true);
    setError("");
    setStatus("Conclua o login do ChatGPT no navegador que foi aberto.");
    try {
      const result = await window.desktopApp!.codexLogin({ accountId });
      updateAccountList(result.accountId, result.account);
      await refresh(result.accountId);
      setStatus("Conta ChatGPT conectada ao Codex.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível autenticar com ChatGPT.");
    } finally {
      setBusy(false);
    }
  }

  async function addAccount() {
    setBusy(true);
    setError("");
    setStatus("Abra a janela do navegador e entre na conta ChatGPT que deseja adicionar.");
    try {
      const result = await window.desktopApp!.codexLogin();
      updateAccountList(result.accountId, result.account);
      await refresh(result.accountId);
      setStatus(
        `Conta ${result.account.email || "ChatGPT"} adicionada. Você pode selecioná-la no chat.`,
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Não foi possível adicionar a conta ChatGPT.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function installAndConnect() {
    setBusy(true);
    setError("");
    setStatus("Instalando o Codex CLI oficial da OpenAI…");
    try {
      await window.desktopApp!.codexInstall();
      const current = await window.desktopApp!.codexStatus({ accountId: profileId });
      setAccount(current.account);
      setLimits(current.rateLimits);
      setModels(current.models);
      if (current.account?.type === "chatgpt" || current.account?.type === "apiKey") {
        setStatus("Codex instalado e conectado à conta já autenticada.");
      } else {
        await login(profileId);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível preparar o Codex.");
    } finally {
      setBusy(false);
    }
  }

  async function startThread() {
    if (!repo) {
      setError("Conecte um repositório GitHub antes de iniciar uma sessão de código.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await window.desktopApp!.codexStartThread({
        repo,
        branch,
        model,
        accountId: profileId,
      });
      setThreadId(result.threadId);
      setLines([]);
      setApprovals([]);
      setStatus(`Sessão pronta em ${repo} · ${result.model}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível iniciar a sessão Codex.");
    } finally {
      setBusy(false);
    }
  }

  async function sendPrompt() {
    const text = prompt.trim();
    if (!text || busy) return;
    setError("");
    setPrompt("");
    setLines((current) => [
      ...current,
      { id: crypto.randomUUID(), role: "user", text },
      { id: crypto.randomUUID(), role: "assistant", text: "" },
    ]);
    setBusy(true);
    try {
      let activeThread = threadId;
      if (!activeThread) {
        if (!repo || !branch)
          throw new Error(
            "Conecte um repositório e selecione uma branch antes de enviar um pedido ao Codex.",
          );
        const created = await window.desktopApp!.codexStartThread({
          repo,
          branch,
          model,
          accountId: profileId,
        });
        activeThread = created.threadId;
        setThreadId(activeThread);
        setStatus(`Sessão pronta em ${repo} · ${created.model}`);
      }
      await window.desktopApp!.codexSendPrompt({
        threadId: activeThread,
        prompt: text,
        accountId: profileId,
      });
    } catch (cause) {
      setBusy(false);
      setError(
        cause instanceof Error ? cause.message : "Não foi possível enviar o pedido ao Codex.",
      );
    }
  }

  async function decide(approval: Approval, decision: "accept" | "decline") {
    try {
      await window.desktopApp!.codexRespondApproval({
        requestId: approval.requestId,
        decision,
        accountId: profileId,
      });
      setApprovals((current) =>
        current.filter((item) => String(item.requestId) !== String(approval.requestId)),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível responder à aprovação.");
    }
  }

  return (
    <section className="codex-panel">
      <div className="codex-heading">
        <div>
          <span className="eyebrow">AGENTE CODEX</span>
          <h3>Use sua conta ChatGPT para programar</h3>
          <p className="muted">
            O Codex trabalha na pasta local do projeto e pede aprovação para comandos ou alterações
            protegidas.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void refresh()}
          aria-label="Atualizar status Codex"
        >
          <RefreshCw size={15} />
        </Button>
      </div>
      {!desktop ? (
        <div className="notice">
          O Codex App Server está disponível somente no aplicativo Desktop.
        </div>
      ) : (
        <>
          <div className="codex-account">
            <div>
              <strong>
                {account?.type === "chatgpt"
                  ? account.email || "ChatGPT conectado"
                  : account?.type === "apiKey"
                    ? "OPENAI_API_KEY configurada"
                    : "Conta ChatGPT não conectada"}
              </strong>
              <span>
                {account?.planType
                  ? `Plano ${account.planType}`
                  : account?.type === "chatgpt"
                    ? "Conta autenticada"
                    : account?.type === "apiKey"
                      ? "Uso cobrado pela API OpenAI"
                      : "Login gratuito ou pago pelo navegador"}
              </span>
              {(settings.codexAccounts?.length ?? 0) > 0 && (
                <select
                  aria-label="Conta ChatGPT do Codex"
                  value={profileId}
                  disabled={busy}
                  onChange={(event) =>
                    onSettingsChange({ ...settings, activeCodexAccountId: event.target.value })
                  }
                >
                  {settings.codexAccounts?.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label || item.email || "Conta ChatGPT"}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {authenticated ? (
              <span className="status-dot connected" />
            ) : (
              <Button disabled={busy} onClick={() => void login()}>
                {busy ? <Loader2 className="spin" /> : <ShieldCheck size={16} />} Entrar com ChatGPT
              </Button>
            )}
          </div>
          <div className="notice">
            Entre na conta desejada pelo navegador. Cada conta adicionada fica em um perfil local
            isolado.
            <div className="codex-install-action">
              <Button variant="outline" disabled={busy} onClick={() => void addAccount()}>
                {busy ? <Loader2 className="spin" /> : <RefreshCw size={15} />} Adicionar outra
                conta
              </Button>
            </div>
          </div>
          {limitSummary(limits) && (
            <div className="notice codex-limits">{limitSummary(limits)}</div>
          )}
          <label className="codex-model">
            Modelo
            <select
              value={model}
              onChange={(event) => setModel(event.target.value)}
              disabled={busy}
            >
              {[...new Set(["gpt-6-luna", ...models.map((item) => item.id)])].map((id) => (
                <option value={id} key={id}>
                  {models.find((item) => item.id === id)?.displayName || id}
                  {id === "gpt-6-luna" ? " · padrão" : ""}
                </option>
              ))}
            </select>
          </label>
          {repo ? (
            <div className="notice codex-repo">
              Projeto conectado: <strong>{repo}</strong>
              {branch ? (
                <>
                  {" "}
                  · branch <strong>{branch}</strong>
                </>
              ) : (
                " · selecione uma branch para continuar."
              )}
            </div>
          ) : (
            <div className="notice">
              Conecte um repositório GitHub para definir a pasta em que o Codex vai trabalhar.
            </div>
          )}
          {!threadId && (
            <Button
              variant="outline"
              disabled={busy || !authenticated || !repo || !branch}
              onClick={() => void startThread()}
            >
              Iniciar conversa Codex
            </Button>
          )}
          {status && (
            <div className="connection-status">
              <span className="status-dot connected" />
              {status}
            </div>
          )}
          {error && (
            <div className="notice codex-error" role="alert">
              {error}
              {/Codex CLI não encontrado/i.test(error) && (
                <div className="codex-install-action">
                  <p>O app pode instalar o CLI oficial e abrir o login do ChatGPT em seguida.</p>
                  <Button disabled={busy} onClick={() => void installAndConnect()}>
                    {busy ? <Loader2 className="spin" /> : <ShieldCheck size={16} />}
                    Instalar e conectar Codex
                  </Button>
                </div>
              )}
            </div>
          )}
          <div className="codex-transcript" aria-live="polite">
            {lines.map((line) => (
              <article className={`codex-line codex-${line.role}`} key={line.id}>
                <strong>
                  {line.role === "user"
                    ? "Você"
                    : line.role === "assistant"
                      ? "Codex"
                      : "Atividade"}
                </strong>
                <p>{line.text || (line.role === "assistant" && busy ? "Pensando…" : "")}</p>
              </article>
            ))}
            <div ref={messagesEnd} />
          </div>
          {approvals.map((approval) => (
            <article className="codex-approval" key={approval.requestId}>
              <strong>
                {approval.method.endsWith("commandExecution/requestApproval")
                  ? "Permitir execução?"
                  : "Permitir edição dos arquivos?"}
              </strong>
              <p>
                {String(
                  approval.params["reason"] ||
                    (approval.params["command"] as string) ||
                    "O agente quer realizar uma ação no projeto.",
                )}
              </p>
              {approval.params["command"] ? <pre>{String(approval.params["command"])}</pre> : null}
              <div>
                <Button variant="outline" onClick={() => void decide(approval, "decline")}>
                  <X size={15} /> Negar
                </Button>
                <Button onClick={() => void decide(approval, "accept")}>
                  <Check size={15} /> Permitir
                </Button>
              </div>
            </article>
          ))}
          <form
            className="codex-composer"
            onSubmit={(event) => {
              event.preventDefault();
              void sendPrompt();
            }}
          >
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              disabled={busy || !authenticated || !repo || !branch}
              placeholder="Descreva a tarefa que o Codex deve fazer neste projeto…"
              rows={3}
            />
            <Button
              type="submit"
              disabled={busy || !prompt.trim() || !authenticated || !repo || !branch}
              aria-label="Enviar pedido ao Codex"
            >
              {busy ? <Loader2 className="spin" /> : <Send size={16} />}
            </Button>
          </form>
          <p className="codex-footnote">
            A cota de uso segue seu plano ChatGPT e os limites atuais do Codex. Uma OPENAI_API_KEY
            usa cobrança da API separada.
          </p>
        </>
      )}
    </section>
  );
}
