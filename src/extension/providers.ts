import {
  FREE_AUTO,
  accountScope,
  freeModels,
  loadCooldowns,
  available,
  markLimited,
  resetTime,
  isLimitError,
} from "./freeModels";
import { selectableProviders, type Attachment, type Provider, type ProviderConfig } from "./types";
import { providerFetch } from "./providerFetch";
type NativeSession = { prompt(input: string): Promise<string>; destroy(): void };
type NativeAPI = {
  availability(): Promise<string>;
  create(options?: { signal: AbortSignal }): Promise<NativeSession>;
};
function nativeAPI(): NativeAPI | undefined {
  return (globalThis as typeof globalThis & { LanguageModel?: NativeAPI }).LanguageModel;
}
export const providerNames: Record<Provider, string> = {
  gemini: "Google Gemini",
  groq: "Groq",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  openai: "OpenAI compatível",
  chrome: "IA nativa do Chrome",
  codex: "OpenAI Codex",
};
export { selectableProviders };
export async function discoverModels(
  provider: Provider,
  config: ProviderConfig,
  signal: AbortSignal,
): Promise<string[]> {
  if (provider !== "ollama" && provider !== "lmstudio")
    throw new Error("A descoberta de modelos está disponível para Ollama e LM Studio.");
  const base = endpoint(config).href.replace(/\/$/, "");
  const response = await providerFetch(`${base}/models`, { signal });
  if (!response.ok)
    throw new Error(
      `${providerNames[provider]} não respondeu. Confira se o servidor está aberto e o endereço está correto.`,
    );
  const data = (await response.json()) as { data?: { id?: string }[] };
  const models = (data.data ?? [])
    .map((model) => model.id)
    .filter((id): id is string => Boolean(id));
  if (!models.length)
    throw new Error("Nenhum modelo encontrado. Baixe um modelo e tente novamente.");
  return models;
}
export function endpoint(config: ProviderConfig): URL {
  const url = new URL(config.url);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Use HTTPS ou HTTP apenas para localhost. Não inclua credenciais na URL.");
  return url;
}
export async function complete(
  provider: Provider,
  config: ProviderConfig,
  system: string,
  input: string,
  signal: AbortSignal,
  attachments: Attachment[] = [],
  webSearch = false,
  compatibilityFallbackDepth = 0,
): Promise<string> {
  if (provider === "codex")
    throw new Error(
      "O Codex usa o App Server local e deve ser chamado pelo fluxo Desktop do chat.",
    );
  if (provider === "chrome") {
    const api = nativeAPI();
    if (!api || (await api.availability()) === "unavailable")
      throw new Error("Prompt API indisponível neste Chrome/dispositivo. Escolha outro provedor.");
    if (attachments.some((a) => a.data))
      throw new Error("Imagens não são suportadas pelo adaptador nativo.");
    const session = await api.create({ signal });
    const stop = () => session.destroy();
    signal.addEventListener("abort", stop);
    try {
      return await session.prompt(`${system}\n\n${input}`);
    } finally {
      signal.removeEventListener("abort", stop);
      session.destroy();
    }
  }
  if (provider === "openrouter" && config.model === FREE_AUTO) {
    if (!config.key) throw new Error("Configure a chave da conta OpenRouter.");
    const base = endpoint(config).href.replace(/\/$/, "");
    const scope = await accountScope(config.key, base, signal);
    const models = await freeModels(base, signal);
    if (!models.length)
      throw new Error("O OpenRouter não listou modelos gratuitos disponíveis neste momento.");
    const attempted = new Set<string>();
    let unavailableReason = "";
    for (let i = 0; i < models.length; i++) {
      const cooldowns = await loadCooldowns(scope);
      const model = available(models, cooldowns, Date.now()).find(
        (candidate) => !attempted.has(candidate),
      );
      if (!model) break;
      attempted.add(model);
      try {
        return await complete(
          provider,
          { ...config, model },
          system,
          input,
          signal,
          attachments,
          webSearch,
        );
      } catch (e) {
        const err = e as Error & { status?: number; reset?: string | null };
        const toolCompatibility =
          err.status === 400 &&
          /toolcall model requires|non-empty ['"]tools['"] array|tool choice/i.test(err.message);
        const limited = Boolean(err.status && isLimitError(err.status, err.message));
        const transientOrIncompatible = Boolean(
          toolCompatibility ||
          err.status === 400 ||
          err.status === 404 ||
          err.status === 422 ||
          (err.status && err.status >= 500),
        );
        if (!limited && !transientOrIncompatible) throw e;
        if (limited) {
          await markLimited(
            model,
            resetTime(Date.now(), err.status!, err.message, err.reset),
            scope,
          );
        } else {
          unavailableReason = toolCompatibility
            ? "há modelos gratuitos incompatíveis com as ferramentas de pesquisa"
            : err.status === 400
              ? "alguns modelos gratuitos rejeitaram o formato desta solicitação"
              : err.status === 404
                ? "alguns modelos foram removidos ou estão indisponíveis"
                : err.status === 422
                  ? "alguns modelos gratuitos retornaram apenas ferramentas ou uma resposta vazia"
                  : "os servidores de alguns modelos estão instáveis";
        }
      }
    }
    const c = await loadCooldowns(scope);
    const now = Date.now();
    const waiting = models.filter((model) => (c[model] ?? 0) > now);
    if (waiting.length === models.length) {
      const next = Math.min(...waiting.map((model) => c[model]!));
      throw new Error(
        `Os limites gratuitos foram confirmados para os modelos disponíveis. O primeiro renova automaticamente a partir de ${new Date(next).toLocaleString()}.`,
      );
    }
    if (unavailableReason)
      throw new Error(
        `Não foi possível usar os modelos gratuitos nesta tentativa porque ${unavailableReason}. Nenhum limite diário de todos os modelos foi confirmado; tente novamente em instantes ou escolha outro provedor.`,
      );
    throw new Error(
      "Nenhum modelo gratuito conseguiu concluir a resposta. Tente novamente em instantes.",
    );
  }
  if (!config.model) throw new Error("Informe o identificador do modelo nas configurações.");
  const base = endpoint(config).href.replace(/\/$/, "");
  if (["gemini", "groq", "openrouter", "openai"].includes(provider) && !config.key)
    throw new Error("Configure a chave do provedor.");
  const images = attachments.filter((a) => a.data);
  if (images.length && !config.vision)
    throw new Error(
      "Confirme nas configurações que este modelo suporta imagens antes de enviá-las.",
    );
  let url: string;
  let body: unknown;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (provider === "gemini") {
    url = `${base}/models/${encodeURIComponent(config.model)}:generateContent`;
    headers["x-goog-api-key"] = config.key;
    body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [
        {
          role: "user",
          parts: [
            { text: input },
            ...images.map((a) => ({
              inlineData: { mimeType: a.type, data: a.data?.split(",")[1] },
            })),
          ],
        },
      ],
      generationConfig: { temperature: 0.2, maxOutputTokens: 16384 },
    };
  } else {
    url = `${base}/chat/completions`;
    if (config.key) headers["Authorization"] = `Bearer ${config.key}`;
    const serverTools =
      provider === "openrouter" && webSearch
        ? [{ type: "openrouter:web_search" }, { type: "openrouter:web_fetch" }]
        : undefined;
    body = {
      model: config.model,
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: images.length
            ? [
                { type: "text", text: input },
                ...images.map((a) => ({ type: "image_url", image_url: { url: a.data } })),
              ]
            : input,
        },
      ],
      temperature: 0.2,
      stream: false,
      ...(serverTools?.length ? { tools: serverTools, tool_choice: "auto" } : {}),
    };
  }
  const response = await providerFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    const meta = (
      data.error as { metadata?: { headers?: Record<string, string>; raw?: string } } | undefined
    )?.metadata;
    const detail = [data.error?.message, meta?.raw].filter(Boolean).join(" — ");
    if (provider === "openrouter" && response.status === 400 && compatibilityFallbackDepth === 0) {
      return complete(
        provider,
        config,
        system,
        input,
        signal,
        attachments,
        !webSearch,
        compatibilityFallbackDepth + 1,
      );
    }
    const err = new Error(
      `${providerNames[provider]} (${response.status}): ${detail || "A requisição foi recusada. Verifique modelo, chave, saldo e disponibilidade."}`,
    ) as Error & { status?: number; reset?: string | null };
    err.status = response.status;
    err.reset =
      response.headers.get("x-ratelimit-reset") ??
      response.headers.get("retry-after") ??
      meta?.headers?.["X-RateLimit-Reset"] ??
      null;
    throw err;
  }
  const data = (await response.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
    choices?: {
      message?: {
        content?: string | { type?: string; text?: string }[] | null;
        refusal?: string | null;
        tool_calls?: { type?: string; function?: { name?: string } }[];
      };
      finish_reason?: string;
    }[];
    promptFeedback?: { blockReason?: string };
  };
  const finish =
    provider === "gemini" ? data.candidates?.[0]?.finishReason : data.choices?.[0]?.finish_reason;
  if (finish === "MAX_TOKENS" || finish === "length")
    throw new Error(
      "A resposta excedeu o limite do modelo. Reduza o pedido; nenhuma alteração foi preparada.",
    );
  const message = data.choices?.[0]?.message;
  const content = message?.content;
  const text =
    provider === "gemini"
      ? data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("")
      : typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part) => part.text ?? "").join("")
          : message?.refusal || "";
  const responseText = text ?? "";
  if (responseText.trim()) return responseText;

  // Some free models only issue a web-search tool call and omit assistant text.
  // Retry that same model once without tools before the free-model router rotates.
  if (provider === "openrouter" && webSearch && compatibilityFallbackDepth === 0) {
    return complete(provider, config, system, input, signal, attachments, false, 1);
  }

  const toolNames = message?.tool_calls
    ?.map((call) => call.function?.name || call.type)
    .filter(Boolean);
  const detail = message?.refusal
    ? ` O modelo informou: ${message.refusal.slice(0, 300)}`
    : toolNames?.length
      ? ` O modelo tentou usar ferramentas sem produzir resposta textual (${toolNames.join(", ")}).`
      : finish
        ? ` Motivo informado pelo modelo: ${finish}.`
        : "";
  const error = new Error(
    `O modelo não retornou texto suficiente para continuar.${detail} Tente novamente ou escolha outro modelo.`,
  ) as Error & { status?: number };
  // A free:auto request treats an empty/tool-only response as model incompatibility,
  // not as a confirmed quota limit, and continues with another free model.
  if (provider === "openrouter") error.status = 422;
  throw error;
}
export async function testProvider(
  provider: Provider,
  config: ProviderConfig,
  signal: AbortSignal,
): Promise<string> {
  await complete(
    provider,
    config,
    "Responda brevemente.",
    "Responda apenas OK para testar a conexão.",
    signal,
  );
  return "Conexão verificada pelo provedor.";
}

export async function discoverImageModels(
  config: ProviderConfig,
  signal: AbortSignal,
): Promise<{ id: string; name: string; description: string }[]> {
  if (!config.key)
    throw new Error("Conecte uma conta OpenRouter para consultar os modelos de imagem.");
  const base = endpoint(config).href.replace(/\/$/, "");
  const response = await providerFetch(`${base}/images/models`, {
    headers: { Authorization: `Bearer ${config.key}` },
    signal,
  });
  if (!response.ok)
    throw new Error(`OpenRouter não conseguiu listar modelos de imagem (${response.status}).`);
  const result = (await response.json()) as {
    data?: {
      id?: string;
      name?: string;
      description?: string;
      architecture?: { input_modalities?: string[]; output_modalities?: string[] };
    }[];
  };
  return (result.data ?? [])
    .filter(
      (model) =>
        model.id &&
        model.architecture?.output_modalities?.includes("image") &&
        model.architecture.input_modalities?.includes("text"),
    )
    .slice(0, 20)
    .map((model) => ({
      id: model.id!,
      name: model.name || model.id!,
      description: (model.description || "").slice(0, 240),
    }));
}

export async function imageModelPricing(
  config: ProviderConfig,
  model: string,
  signal: AbortSignal,
): Promise<string> {
  if (!/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(model)) throw new Error("Modelo de imagem inválido.");
  const base = endpoint(config).href.replace(/\/$/, "");
  const response = await providerFetch(`${base}/images/models/${model}/endpoints`, {
    headers: { Authorization: `Bearer ${config.key}` },
    signal,
  });
  if (!response.ok) throw new Error("Não foi possível consultar o preço do modelo de imagem.");
  const result = (await response.json()) as {
    endpoints?: {
      provider_name?: string;
      pricing?: { billable?: string; unit?: string; cost_usd?: number }[];
    }[];
  };
  const entries = (result.endpoints ?? [])
    .flatMap((endpoint) =>
      (endpoint.pricing ?? [])
        .filter((price) => typeof price.cost_usd === "number")
        .map(
          (price) =>
            `${endpoint.provider_name || "Provedor"}: US$ ${price.cost_usd} por ${price.unit || "unidade"} (${price.billable || "geração"})`,
        ),
    )
    .slice(0, 6);
  if (!entries.length)
    throw new Error(
      "O catálogo não informou o preço deste modelo; para evitar uma cobrança sem transparência, a imagem não será gerada.",
    );
  return entries.join("\n");
}

export async function generateRasterImage(
  config: ProviderConfig,
  model: string,
  prompt: string,
  signal: AbortSignal,
): Promise<{ base64: string; mimeType: string; cost?: number }> {
  if (!config.key) throw new Error("Conecte uma conta OpenRouter antes de gerar imagens.");
  if (!prompt.trim() || prompt.length > 5000)
    throw new Error("Descrição da imagem inválida ou extensa demais.");
  const base = endpoint(config).href.replace(/\/$/, "");
  const response = await providerFetch(`${base}/images`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, prompt, response_format: "b64_json" }),
    signal,
  });
  const result = (await response.json().catch(() => ({}))) as {
    data?: { b64_json?: string; media_type?: string }[];
    usage?: { cost?: number };
    error?: { message?: string };
  };
  if (!response.ok)
    throw new Error(
      `OpenRouter (${response.status}): ${result.error?.message || "A geração de imagem falhou."}`,
    );
  const image = result.data?.[0];
  if (!image?.b64_json || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.b64_json))
    throw new Error("OpenRouter não retornou uma imagem válida.");
  if (image.b64_json.length > 14_000_000)
    throw new Error("A imagem gerada excede o limite local de 10 MB.");
  return {
    base64: image.b64_json,
    mimeType: image.media_type || "image/png",
    ...(typeof result.usage?.cost === "number" ? { cost: result.usage.cost } : {}),
  };
}
