import type { Change, Pending, Snapshot, TreeFile } from "./types";
export const MAX_FILE_BYTES = 160_000;
export const MAX_CONTEXT_BYTES = 600_000;
export function sensitivePath(path: string): boolean {
  return /(^|\/)(\.env($|\.)|\.npmrc|\.pypirc|credentials[^/]*|id_(rsa|ed25519)|secrets?([./]|$))|\.(pem|key|p12|pfx|crt|cer)$/i.test(
    path,
  );
}
export function sensitiveContent(text: string): boolean {
  return /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:api[_-]?key|password|secret|access[_-]?token)\s*[:=]\s*["']?[a-zA-Z0-9_+/-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[a-zA-Z0-9_-]{20,}/i.test(
    text,
  );
}
export function safePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length < 500 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").some((p) => !p || p === "." || p === ".." || p === ".git") &&
    !Array.from(path).some((ch) => ch.charCodeAt(0) < 32)
  );
}
export function findTreeFile(path: string, files: TreeFile[]): TreeFile | undefined {
  const exact = files.find((file) => file.path === path);
  if (exact) return exact;
  const matches = files.filter(
    (file) => file.path.toLocaleLowerCase() === path.toLocaleLowerCase(),
  );
  return matches.length === 1 ? matches[0] : undefined;
}
export function textFile(path: string): boolean {
  return !/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf|zip|gz|mp[34]|wav|exe|bin|lock)$/i.test(path);
}
export function redact(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets)
    if (secret.length > 3) result = result.split(secret).join("[credencial removida]");
  return result.replace(
    /gh[pousr]_[A-Za-z0-9]{20,}|sk-[a-zA-Z0-9_-]{20,}/g,
    "[credencial removida]",
  );
}
export function validateChanges(raw: unknown, files: TreeFile[], snapshots: Snapshot[]): Change[] {
  if (!Array.isArray(raw) || raw.length > 40)
    throw new Error("A IA deve retornar no máximo 40 alterações estruturadas.");
  const seen = new Set<string>();
  return raw.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Error("Alteração inválida.");
    const value = item as Record<string, unknown>;
    const path = value["path"];
    const operation = value["operation"];
    const content = value["content"];
    if (typeof path !== "string" || !safePath(path) || seen.has(path))
      throw new Error("Caminho inválido ou duplicado na resposta da IA.");
    seen.add(path);
    if (sensitivePath(path)) throw new Error(`Alteração de arquivo sensível bloqueada: ${path}`);
    if (operation !== "create" && operation !== "update" && operation !== "delete")
      throw new Error("Operação desconhecida.");
    if (
      operation !== "delete" &&
      (typeof content !== "string" ||
        new TextEncoder().encode(content).length > MAX_FILE_BYTES ||
        content.includes("\0"))
    )
      throw new Error(`Conteúdo inválido ou muito grande: ${path}`);
    if (typeof content === "string" && sensitiveContent(content))
      throw new Error(`Possível credencial no conteúdo gerado: ${path}`);
    const exists = files.find((f) => f.path === path);
    const original = snapshots.find((f) => f.path === path) ?? null;
    if (operation === "create" && exists) throw new Error(`Arquivo já existe: ${path}`);
    if (operation !== "create" && (!exists || !original))
      throw new Error(`A IA precisa ler o arquivo antes de alterá-lo: ${path}`);
    if (exists && !["100644", "100755"].includes(exists.mode))
      throw new Error("Links e submódulos não podem ser modificados.");
    return {
      path,
      operation,
      content: operation === "delete" ? "" : String(content),
      summary: typeof value["summary"] === "string" ? value["summary"] : "",
      original,
    };
  });
}

async function readVerifiedLocalFiles(
  paths: string[],
  repo: string,
  allowSensitive: (path: string) => Promise<boolean>,
): Promise<Snapshot[]> {
  if (!window.desktopApp || !paths.length) return [];
  for (const path of paths)
    if (!safePath(path) || sensitivePath(path))
      throw new Error(`Leitura local bloqueada para o caminho: ${path}`);
  const localFiles = await window.desktopApp.readWorkingFiles({ repo, paths });
  let total = 0;
  for (const file of localFiles) {
    total += file.content.length;
    if (total > MAX_CONTEXT_BYTES)
      throw new Error("Os arquivos locais a reconciliar excedem o limite seguro de contexto.");
    if (sensitiveContent(file.content) && !(await allowSensitive(file.path)))
      throw new Error(
        `Envio do arquivo local cancelado: ${file.path}. O conteúdo não foi enviado ao provedor de IA.`,
      );
  }
  return localFiles;
}

/** Reads local files that differ from the proposed changes and were not yet reconciled. */
export async function readLocalConflicts(
  changes: Change[],
  repo: string,
  allowSensitive: (path: string) => Promise<boolean>,
  priorChanges: Change[] = [],
): Promise<Snapshot[]> {
  if (!window.desktopApp || !changes.length) return [];
  const candidates = changes.filter(
    (change) =>
      change.encoding !== "base64" &&
      (change.operation === "create" || change.operation === "update"),
  );
  const paths = [...new Set(candidates.map((change) => change.path))];
  const localFiles = await readVerifiedLocalFiles(paths, repo, allowSensitive);
  const changeByPath = new Map(candidates.map((change) => [change.path, change]));
  const priorByPath = new Map(priorChanges.map((change) => [change.path, change]));
  return localFiles.filter((file) => {
    const change = changeByPath.get(file.path);
    if (!change) return false;
    if (change.localOriginal?.sha === file.sha) return false;
    if (change.content === file.content) return false;
    const prior = priorByPath.get(file.path);
    if (prior && prior.operation !== "delete" && prior.content === file.content) return false;
    if (change.operation === "update" && change.original?.sha === file.sha) return false;
    return true;
  });
}

/** Reads existing local files that a model incorrectly proposed as new files. */
export async function readLocalCreateConflicts(
  raw: unknown,
  repo: string,
  allowSensitive: (path: string) => Promise<boolean>,
): Promise<Snapshot[]> {
  if (!window.desktopApp || !Array.isArray(raw)) return [];
  const paths = [
    ...new Set(
      raw.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const value = item as Record<string, unknown>;
        return value["operation"] === "create" &&
          value["encoding"] !== "base64" &&
          typeof value["path"] === "string"
          ? [value["path"]]
          : [];
      }),
    ),
  ];
  const localFiles = await readVerifiedLocalFiles(paths, repo, allowSensitive);
  const proposedByPath = new Map(
    paths.map((path) => {
      const candidate = raw.find(
        (item) =>
          item && typeof item === "object" && (item as Record<string, unknown>)["path"] === path,
      ) as Record<string, unknown> | undefined;
      return [path, typeof candidate?.["content"] === "string" ? candidate["content"] : ""];
    }),
  );
  return localFiles.filter((file) => proposedByPath.get(file.path) !== file.content);
}

/** Combines a new model proposal with work that is still pending for the same Git base. */
export function mergePendingChanges(previous: Change[], proposed: Change[]): Change[] {
  const merged = new Map(previous.map((change) => [change.path, change]));
  for (const next of proposed) {
    const prior = merged.get(next.path);
    if (!prior) {
      merged.set(next.path, next);
      continue;
    }

    if (prior.operation === "create" && next.operation === "delete") {
      merged.delete(next.path);
      continue;
    }

    let operation = next.operation;
    if (prior.operation === "create") operation = "create";
    else if (prior.operation === "delete" && next.operation !== "delete") operation = "update";
    const localOriginal = next.localOriginal ?? prior.localOriginal;
    merged.set(next.path, {
      ...next,
      operation,
      content: operation === "delete" ? "" : next.content,
      original: prior.original ?? next.original,
      ...(localOriginal ? { localOriginal } : {}),
      summary: next.summary || prior.summary,
    });
  }
  if (merged.size > 40)
    throw new Error("O trabalho acumulado excede 40 arquivos. Envie uma parte antes de continuar.");
  return [...merged.values()];
}

/** Normalizes model operations for files created/removed in the pending local proposal. */
export function normalizePendingOperations(raw: unknown, previous: Change[]): unknown {
  if (!Array.isArray(raw)) return raw;
  const priorByPath = new Map(previous.map((change) => [change.path, change]));
  return raw.flatMap((item) => {
    if (!item || typeof item !== "object") return [item];
    const value = item as Record<string, unknown>;
    const prior = typeof value["path"] === "string" ? priorByPath.get(value["path"]) : undefined;
    if (!prior) return [item];
    if (prior.operation === "create" && value["operation"] === "delete") return [];
    if (prior.operation === "create") return [{ ...value, operation: "create" }];
    if (prior.operation === "delete" && value["operation"] !== "delete")
      return [{ ...value, operation: "update" }];
    if (prior.operation === "update" && value["operation"] === "create")
      return [{ ...value, operation: "update" }];
    return [item];
  });
}

/** Advances pending work only when its affected files are unchanged remotely. */
export function rebasePendingChanges(
  pending: Pending | null | undefined,
  base: string,
  files: TreeFile[],
): Pending | null {
  if (!pending) return null;
  if (pending.base === base) return pending;

  const conflicts: string[] = [];
  const remaining: Change[] = [];
  for (const change of pending.changes) {
    const remote = files.find((file) => file.path === change.path);
    if (change.operation === "create") {
      if (remote) conflicts.push(change.path);
      else remaining.push(change);
      continue;
    }
    if (change.operation === "delete" && !remote) continue;
    if (!remote || !change.original || remote.sha !== change.original.sha) {
      conflicts.push(change.path);
      continue;
    }
    remaining.push(change);
  }

  if (conflicts.length)
    throw new Error(
      `O GitHub e este projeto alteraram os mesmos arquivos: ${conflicts.slice(0, 8).join(", ")}${conflicts.length > 8 ? ` e mais ${conflicts.length - 8}` : ""}. As versões locais foram preservadas. Revise o conflito antes de enviar novas alterações.`,
    );
  if (!remaining.length) return null;
  const { validation: _validation, ...rebasedPending } = pending;
  return { ...rebasedPending, base, changes: remaining };
}
