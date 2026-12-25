import { ApiError, FinishReason, GoogleGenAI, ThinkingLevel, type GenerateContentConfig } from "@google/genai";
import * as z from "zod/v4";
import {
  ProviderError,
  statusError,
  type Effort,
  type ModelProvider,
  type ModelReply,
  type ModelRequest,
} from "./provider.ts";

const REQUEST_TIMEOUT_MS = 120_000;
/** Three levels, whatever the configuration asks for beyond them. */
const THINKING: Record<Effort, ThinkingLevel> = {
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
  xhigh: ThinkingLevel.HIGH,
  max: ThinkingLevel.HIGH,
};

export class GeminiProvider implements ModelProvider {
  readonly name = "gemini";
  private readonly client: GoogleGenAI;

  constructor(apiKey: string, baseUrl?: string) {
    this.client = new GoogleGenAI({
      apiKey,
      vertexai: false,
      httpOptions: { timeout: REQUEST_TIMEOUT_MS, ...(baseUrl ? { baseUrl } : {}) },
    });
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    const config: GenerateContentConfig = {
      abortSignal: signal,
      systemInstruction: request.system,
      // Includes thinking.
      maxOutputTokens: request.maxOutputTokens,
      thinkingConfig: { thinkingLevel: THINKING[request.effort] },
      responseMimeType: "application/json",
      responseJsonSchema: z.toJSONSchema(request.schema),
    };
    try {
      const r = await this.client.models.generateContent({ model: request.model, contents: request.user, config });
      const reason = r.candidates?.[0]?.finishReason;
      const cached = r.usageMetadata?.cachedContentTokenCount ?? 0;
      return {
        text: r.text ?? "",
        stop: reason === FinishReason.STOP ? "complete" : reason === FinishReason.MAX_TOKENS ? "truncated" : "refused",
        usage: {
          input: (r.usageMetadata?.promptTokenCount ?? 0) - cached,
          output: (r.usageMetadata?.candidatesTokenCount ?? 0) + (r.usageMetadata?.thoughtsTokenCount ?? 0),
          cacheRead: cached,
          cacheWrite: 0,
        },
      };
    } catch (error) {
      if (error instanceof ApiError) throw statusError(error.status);
      if (signal.aborted) throw new ProviderError("Request cancelled", "ambiguous", false);
      throw new ProviderError("Connection lost or timed out", "ambiguous", true);
    }
  }

  async countTokens<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<number> {
    // The Gemini API counts contents only, so the instructions and schema go in as text.
    const contents = `${request.system}\n${JSON.stringify(z.toJSONSchema(request.schema))}\n${request.user}`;
    const { totalTokens } = await this.client.models.countTokens({
      model: request.model,
      contents,
      config: { abortSignal: signal },
    });
    if (!totalTokens) throw new ProviderError("No token count", "unbilled", false);
    return totalTokens;
  }
}
