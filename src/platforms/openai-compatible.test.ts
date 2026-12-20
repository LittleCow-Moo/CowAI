import assert from "node:assert/strict";
import { test } from "node:test";
import {
  streamOpenAICompletion,
  toOpenAIMessages,
  toOpenAITools,
} from "./openai-compatible.js";

void test("converts Cow history, tool calls, and tool responses", () => {
  const messages = toOpenAIMessages(
    [
      { role: "user", parts: [{ text: "What is 2 + 2?" }] },
      {
        role: "model",
        parts: [
          { functionCall: { name: "Calculate", args: { expression: "2 + 2" } } },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "Calculate",
              response: { result: 4 },
            },
          },
        ],
      },
      { role: "model", parts: [{ text: "The answer is 4." }] },
    ],
    "You are Cow.",
  );

  assert.deepEqual(messages, [
    { role: "system", content: "You are Cow." },
    { role: "user", content: "What is 2 + 2?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1_0",
          type: "function",
          function: {
            name: "Calculate",
            arguments: '{"expression":"2 + 2"}',
          },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call_1_0",
      content: '{"result":4}',
    },
    { role: "assistant", content: "The answer is 4." },
  ]);
});

void test("converts tool schemas to OpenAI format", () => {
  assert.deepEqual(
    toOpenAITools([
      {
        functionDeclarations: [
          {
            name: "Lookup",
            description: "Look something up.",
            parameters: {
              type: "OBJECT",
              properties: {
                query: { type: "STRING" },
              },
              required: ["query"],
            },
          },
        ],
      },
    ]),
    [
      {
        type: "function",
        function: {
          name: "Lookup",
          description: "Look something up.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
    ],
  );
});

void test("streams content and assembles fragmented upstream tool calls", async () => {
  const events = [
    { choices: [{ delta: { content: "Hello" } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                function: { name: "Get", arguments: '{"query":' },
              },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                function: { name: "Weather", arguments: '"Taipei"}' },
              },
            ],
          },
        },
      ],
    },
  ];
  const body = new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
        );
      }
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  let requestBody:
    | {
        messages?: Array<{ content?: unknown }>;
        stream?: boolean;
        model?: string;
      }
    | undefined;
  let requestHeaders: HeadersInit | undefined;
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
    requestHeaders = init?.headers;
    return new Response(body, { status: 200 });
  }) as typeof fetch;

  const result = [];
  for await (const item of streamOpenAICompletion({
    baseUrl: "https://upstream.example/v1/",
    apiKey: "secret",
    model: "test-model",
    systemPrompt: "system prompt",
    contents: [{ role: "user", parts: [{ text: "Hi" }] }],
    fetcher,
  })) {
    result.push(item);
  }

  assert.deepEqual(result, [
    { text: "Hello" },
    {
      functionCall: {
        name: "GetWeather",
        args: { query: "Taipei" },
      },
    },
  ]);
  assert.equal(new Headers(requestHeaders).get("authorization"), "Bearer secret");
  assert.equal(requestBody?.messages?.[0].content, "system prompt");
  assert.equal(requestBody?.stream, true);
  assert.equal(requestBody?.model, "test-model");
});

void test("reports upstream HTTP failures", async () => {
  const fetcher = (async () =>
    new Response("bad credentials", { status: 401 })) as typeof fetch;
  const iterator = streamOpenAICompletion({
    baseUrl: "https://upstream.example/v1",
    model: "test-model",
    systemPrompt: "",
    contents: [{ role: "user", parts: [{ text: "Hi" }] }],
    fetcher,
  });

  await assert.rejects(
    async () => {
      for await (const _item of iterator) {
        // The mocked upstream rejects before yielding any content.
      }
    },
    /returned 401: bad credentials/,
  );
});
