import { inDesktop } from "./desktopRuntime";

export async function providerFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  if (!inDesktop()) return fetch(input, init);
  const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value;
  });
  const id = crypto.randomUUID();
  const cancel = () => window.desktopApp?.cancelProviderRequest(id);
  init.signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (init.signal?.aborted)
      throw new DOMException("A solicitação foi interrompida.", "AbortError");
    const result = await window.desktopApp!.providerRequest({
      id,
      url,
      method: init.method || "GET",
      headers,
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    });
    if (init.signal?.aborted)
      throw new DOMException("A solicitação foi interrompida.", "AbortError");
    return new Response(result.body, { status: result.status, headers: result.headers });
  } finally {
    init.signal?.removeEventListener("abort", cancel);
  }
}
