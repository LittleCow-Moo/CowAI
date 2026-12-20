type CompatiblePart = {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  functionCall?: { name?: string; args?: Record<string, unknown> };
  functionResponse?: { name?: string; response?: unknown };
};

type CompatibleContent = {
  role?: string;
  parts?: CompatiblePart[];
};

type OpenAIMessage = Record<string, unknown> & { role: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const schemaType = (value: unknown): unknown => {
  if (typeof value === "string") {
    const lowerCase = value.toLowerCase();
    return [
      "object",
      "array",
      "string",
      "number",
      "integer",
      "boolean",
    ].includes(lowerCase)
      ? lowerCase
      : value;
  }
  if (Array.isArray(value)) return value.map(schemaType);
  if (!value || typeof value !== "object") return value;

  const schema = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== "nullable")
      .map(([key, child]) => [key, schemaType(child)]),
  );
};

export const toOpenAITools = (toolList: unknown[]) =>
  toolList.flatMap((tool) => {
    if (!isRecord(tool) || !Array.isArray(tool.functionDeclarations)) return [];
    return tool.functionDeclarations.flatMap((declaration) => {
      if (!isRecord(declaration) || typeof declaration.name !== "string")
        return [];
      return [
        {
          type: "function",
          function: {
            name: declaration.name,
            ...(typeof declaration.description === "string"
              ? { description: declaration.description }
              : {}),
            parameters: schemaType(
              declaration.parameters || { type: "object" },
            ),
          },
        },
      ];
    });
  });

export const toOpenAIMessages = (
  contents: CompatibleContent[],
  systemPrompt: string,
): OpenAIMessage[] => {
  const messages: OpenAIMessage[] = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });

  const callIds = new Map<string, string[]>();
  contents.forEach((turn, turnIndex) => {
    if (!Array.isArray(turn.parts)) return;
    if (turn.role === "model") {
      const text = turn.parts
        .map((part) => part.text || "")
        .filter(Boolean)
        .join("");
      const toolCalls = turn.parts
        .filter((part) => part.functionCall?.name)
        .flatMap((part, callIndex) => {
          const call = part.functionCall;
          if (!call?.name) return [];
          const name = call.name;
          const id = `call_${turnIndex}_${callIndex}`;
          const ids = callIds.get(name) || [];
          ids.push(id);
          callIds.set(name, ids);
          return [
            {
              id,
              type: "function",
              function: {
                name,
                arguments: JSON.stringify(call.args || {}),
              },
            },
          ];
        });
      if (text || toolCalls.length) {
        messages.push({
          role: "assistant",
          content: text || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        });
      }
      return;
    }

    const textParts: string[] = [];
    const imageParts: Array<Record<string, unknown>> = [];
    const functionResponses: CompatiblePart["functionResponse"][] = [];
    for (const part of turn.parts) {
      if (part.text) textParts.push(part.text);
      if (part.inlineData?.data) {
        imageParts.push({
          type: "image_url",
          image_url: {
            url: `data:${part.inlineData.mimeType || "application/octet-stream"};base64,${part.inlineData.data}`,
          },
        });
      }
      if (part.functionResponse) functionResponses.push(part.functionResponse);
    }
    for (const response of functionResponses) {
      const name = response?.name || "";
      const ids = callIds.get(name) || [];
      const toolCallId = ids.shift() || `call_missing_${messages.length}`;
      const result = response?.response;
      const content =
        result &&
        typeof result === "object" &&
        typeof (result as Record<string, unknown>).content === "string"
          ? (result as Record<string, unknown>).content
          : JSON.stringify(result ?? {});
      messages.push({
        role: "tool",
        tool_call_id: toolCallId,
        content,
      });
    }

    if (textParts.length || imageParts.length) {
      const text = textParts.join("");
      messages.push({
        role: "user",
        content: imageParts.length
          ? [
              ...(text ? [{ type: "text", text }] : []),
              ...imageParts,
            ]
          : text,
      });
    }
  });
  return messages;
};

type StreamOptions = {
  baseUrl: string;
  apiKey?: string;
  model: string;
  systemPrompt: string;
  contents: CompatibleContent[];
  tools?: unknown[];
  fetcher?: typeof fetch;
};

export async function* streamOpenAICompletion(options: StreamOptions) {
  const endpoint = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;

  const response = await (options.fetcher || fetch)(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: options.model,
      messages: toOpenAIMessages(options.contents, options.systemPrompt),
      ...(options.tools?.length ? { tools: toOpenAITools(options.tools) } : {}),
      stream: true,
    }),
  });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 2000);
    throw new Error(
      `OpenAI-compatible upstream returned ${response.status}: ${body || response.statusText}`,
    );
  }
  if (!response.body) throw new Error("Upstream response did not include a body.");

  let buffered = "";
  const toolCalls = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();
  const decoder = new TextDecoder();

  const readEvent = (event: string): string | undefined => {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return;
    const parsed = JSON.parse(data);
    const choice = parsed.choices?.[0];
    const delta = choice?.delta || choice?.message || {};
    const text =
      typeof delta.content === "string" && delta.content
        ? delta.content
        : undefined;
    for (const call of delta.tool_calls || []) {
      const index = Number(call.index || 0);
      const current = toolCalls.get(index) || {
        id: call.id || `call_${index}`,
        name: "",
        arguments: "",
      };
      if (call.id) current.id = call.id;
      if (call.function?.name) current.name += call.function.name;
      if (call.function?.arguments)
        current.arguments += call.function.arguments;
      toolCalls.set(index, current);
    }
    if (delta.function_call) {
      const current = toolCalls.get(0) || {
        id: "call_0",
        name: "",
        arguments: "",
      };
      if (delta.function_call.name) current.name += delta.function_call.name;
      if (delta.function_call.arguments)
        current.arguments += delta.function_call.arguments;
      toolCalls.set(0, current);
    }
    return text;
  };

  for await (const chunk of response.body) {
    buffered += decoder.decode(chunk, { stream: true });
    let boundary: number;
    while ((boundary = buffered.search(/\r?\n\r?\n/)) !== -1) {
      const event = buffered.slice(0, boundary);
      const separator = buffered.slice(boundary).match(/^\r?\n\r?\n/)?.[0];
      buffered = buffered.slice(boundary + (separator?.length || 2));
      const text = readEvent(event);
      if (text) yield { text };
    }
  }
  buffered += decoder.decode();
  if (buffered.trim()) {
    const text = readEvent(buffered);
    if (text) yield { text };
  }

  for (const call of [...toolCalls.values()]) {
    if (!call.name) continue;
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.arguments || "{}");
    } catch {
      throw new Error(`Upstream returned invalid arguments for tool ${call.name}.`);
    }
    yield { functionCall: { name: call.name, args } };
  }
}
