import { describe, expect, it } from "vitest";
import { parseModelJson } from "@/extension/modelJson";

describe("parseModelJson", () => {
  it("reads a plain JSON object", () => {
    expect(parseModelJson('{"answer":"ok"}')).toEqual({ answer: "ok" });
  });

  it("accepts fenced JSON with uppercase language labels", () => {
    expect(parseModelJson('```JSON\n{"answer":"ok"}\n```')).toEqual({ answer: "ok" });
  });

  it("extracts the object when the model adds a short introduction", () => {
    expect(parseModelJson('Resultado:\n{"answer":"texto com } dentro"}\nPronto.')).toEqual({
      answer: "texto com } dentro",
    });
  });

  it("rejects malformed JSON so the caller can request a corrected response", () => {
    expect(() => parseModelJson('{"answer": }')).toThrow("invalid_model_json");
  });
});
