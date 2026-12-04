import { afterEach, describe, expect, it, vi } from "vitest";
import { isLocalConflictError, reconcileChangesWithLocal } from "./localReconcile";
import { readLocalConflicts } from "./security";
import type { Change, Snapshot } from "./types";

describe("Reconciliação de conflitos locais", () => {
  afterEach(() => {
    delete (window as { desktopApp?: unknown }).desktopApp;
  });

  it("identifica mensagens de proteção contra sobrescrita local", () => {
    expect(
      isLocalConflictError(
        new Error(
          "Já existe uma versão local diferente de package.json. Ela foi preservada; revise antes de criar o arquivo.",
        ),
      ),
    ).toBe(true);
    expect(
      isLocalConflictError(
        new Error(
          "O arquivo local package.json foi alterado fora do assistente desde a última proposta.",
        ),
      ),
    ).toBe(true);
    expect(
      isLocalConflictError(
        new Error("O arquivo local src/App.tsx difere da revisão usada como base."),
      ),
    ).toBe(true);
    expect(isLocalConflictError(new Error("Falha de rede no GitHub"))).toBe(false);
  });

  it("detecta apenas arquivos locais modificados fora da proposta anterior", async () => {
    const diskFiles: Snapshot[] = [
      {
        path: "package.json",
        sha: "disk-pkg-sha",
        content: '{"dependencies":{"react":"^19.0.0","@types/react":"^19.0.0"}}',
        mode: "100644",
      },
      {
        path: "src/App.tsx",
        sha: "disk-app-sha",
        content: "export function App() { return <div>prior</div>; }",
        mode: "100644",
      },
    ];
    (window as { desktopApp?: unknown }).desktopApp = {
      readWorkingFiles: vi.fn().mockResolvedValue(diskFiles),
    };

    const changes: Change[] = [
      {
        path: "package.json",
        operation: "create",
        content: '{"dependencies":{"react":"^19.0.0"}}',
        summary: "Cria package.json",
        original: null,
      },
      {
        path: "src/App.tsx",
        operation: "create",
        content: "export function App() { return <div>next</div>; }",
        summary: "Atualiza App",
        original: null,
      },
    ];
    const priorChanges: Change[] = [
      {
        path: "src/App.tsx",
        operation: "create",
        content: "export function App() { return <div>prior</div>; }",
        summary: "Versão anterior",
        original: null,
      },
    ];

    const conflicts = await readLocalConflicts(
      changes,
      "owner/repo",
      async () => false,
      priorChanges,
    );
    expect(conflicts.map((file) => file.path)).toEqual(["package.json"]);
  });

  it("integra o arquivo local em conflito e anexa localOriginal com o SHA do disco", async () => {
    const diskPkg: Snapshot = {
      path: "package.json",
      sha: "disk-sha-123",
      content: '{"devDependencies":{"@types/react":"^19.0.0"}}',
      mode: "100644",
    };
    (window as { desktopApp?: unknown }).desktopApp = {
      readWorkingFiles: vi.fn().mockResolvedValue([diskPkg]),
    };

    const changes: Change[] = [
      {
        path: "package.json",
        operation: "create",
        content: '{"dependencies":{"react":"^19.0.0"}}',
        summary: "Cria package.json",
        original: null,
      },
    ];

    const result = await reconcileChangesWithLocal({
      repo: "owner/repo",
      prompt: "Criar app",
      changes,
      files: [],
      snapshots: [],
      allowSensitive: async () => false,
      askReconciliation: async () =>
        JSON.stringify({
          changes: [
            {
              path: "package.json",
              operation: "create",
              content:
                '{"dependencies":{"react":"^19.0.0"},"devDependencies":{"@types/react":"^19.0.0"}}',
              summary: "Integra package.json com @types/react local",
            },
          ],
        }),
    });

    expect(result.reconciledCount).toBe(1);
    expect(result.changes[0]?.localOriginal).toEqual(diskPkg);
    expect(result.changes[0]?.content).toContain("@types/react");
  });
});
