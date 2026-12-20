import express from "express";
import crypto from "node:crypto";
import { JsonDB, Config } from "node-json-db";
import { WebSocket } from "ws";

const db = new JsonDB(new Config("rateLimit", true, true));
const savedMsg = new JsonDB(new Config("savedMessages", true, true));
const models = [
  {
    id: "cow",
    object: "model",
    created: 1720007766,
    owned_by: "littlecow",
  },
  {
    id: "mathcow",
    object: "model",
    created: 1723958460,
    owned_by: "littlecow",
  },
];

const openAIError = (
  message: string,
  type = "invalid_request_error",
  code?: string,
) => ({
  error: {
    message,
    type,
    ...(code ? { code } : {}),
  },
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const getTextAndImages = (content: unknown) => {
  if (typeof content === "string") return { text: content, inlineData: [] };
  if (!Array.isArray(content)) return { text: "", inlineData: [] };

  const text: string[] = [];
  const inlineData: Array<{
    inlineData: { mimeType: string; data: string };
  }> = [];
  for (const candidate of content) {
    if (!isRecord(candidate)) continue;
    if (candidate.type === "text" && typeof candidate.text === "string") {
      text.push(candidate.text);
    } else if (
      candidate.type === "image_url" &&
      isRecord(candidate.image_url) &&
      typeof candidate.image_url.url === "string"
    ) {
      const url = candidate.image_url.url;
      const dataUrl = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url);
      if (dataUrl) {
        inlineData.push({
          inlineData: {
            mimeType: dataUrl[1],
            data: dataUrl[2],
          },
        });
      } else {
        text.push(url);
      }
    }
  }
  return { text: text.join(""), inlineData };
};

type SavedPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: { content: string } } };
type SavedMessage = { role: "user" | "model"; parts: SavedPart[] };

const toSavedMessages = (messages: unknown[]) => {
  const toolNames = new Map<string, string>();
  const saved: SavedMessage[] = [];
  const systemInstructions: string[] = [];

  for (const candidate of messages) {
    if (!isRecord(candidate) || typeof candidate.role !== "string") continue;
    const message = candidate;
    const role = message.role;
    const { text, inlineData } = getTextAndImages(message.content);

    if (role === "system" || role === "developer") {
      if (text.trim()) systemInstructions.push(text);
      continue;
    }
    if (role === "assistant") {
      const parts: SavedPart[] = [];
      if (text) parts.push({ text });
      const toolCalls = Array.isArray(message.tool_calls)
        ? message.tool_calls
        : [];
      for (const candidateCall of toolCalls) {
        if (!isRecord(candidateCall)) continue;
        const call = candidateCall;
        const functionCall = call.function;
        if (!isRecord(functionCall)) continue;
        const name = functionCall.name;
        if (typeof name !== "string" || !name) continue;
        if (typeof call.id === "string") toolNames.set(call.id, name);
        let args: Record<string, unknown> = {};
        try {
          const parsedArguments =
            typeof functionCall.arguments === "string"
              ? JSON.parse(functionCall.arguments)
              : functionCall.arguments;
          if (isRecord(parsedArguments)) args = parsedArguments;
        } catch {
          // Invalid tool arguments are ignored and left as an empty object.
        }
        parts.push({
          functionCall: {
            name,
            args,
          },
        });
      }
      if (parts.length) saved.push({ role: "model", parts });
      continue;
    }
    if (role === "tool" || role === "function") {
      const name =
        (typeof message.name === "string" ? message.name : undefined) ||
        (typeof message.tool_call_id === "string"
          ? toolNames.get(message.tool_call_id)
          : undefined) ||
        "Tool";
      saved.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name,
              response: { content: text },
            },
          },
        ],
      });
      continue;
    }
    if (role === "user" && (text || inlineData.length)) {
      saved.push({
        role: "user",
        parts: [...(text ? [{ text }] : []), ...inlineData],
      });
    }
  }
  return {
    messages: saved.slice(-20),
    systemInstruction: systemInstructions.join("\n\n"),
  };
};

export default (app) => {
  app.use("/api/oai/v1", express.json({ limit: "10mb" }));
  app.use("/api/oai/v1", (error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = Number(error?.status) || 400;
    res
      .status(status)
      .json(
        openAIError(
          status === 413 ? "Request body is too large." : "Invalid JSON request body.",
        ),
      );
  });

  const checkApiKey = async (req, res, next) => {
    const authorization = req.headers.authorization;
    const apiKey =
      typeof authorization === "string" &&
      authorization.startsWith("Bearer ")
        ? authorization.slice(7).trim()
        : "";
    if (!apiKey) {
      return res
        .status(401)
        .json(openAIError("Missing or invalid API key.", "authentication_error"));
    }
    try {
      const allowedKeys = await db.getObjectDefault("/keys", []);
      if (apiKey !== process.env.ADMIN_KEY && !allowedKeys.includes(apiKey)) {
        return res
          .status(401)
          .json(openAIError("Incorrect API key provided.", "authentication_error"));
      }
      req.cowApiKey = apiKey;
      next();
    } catch (error) {
      next(error);
    }
  };

  app.post(
    "/api/oai/v1/chat/completions",
    checkApiKey,
    async (req, res) => {
      const { messages, model = "cow", stream = false } = req.body || {};
      if (!Array.isArray(messages) || messages.length === 0) {
        return res
          .status(400)
          .json(openAIError("'messages' must be a non-empty array."));
      }
      const selectedModel = models.find((item) => item.id === model);
      if (!selectedModel) {
        return res
          .status(404)
          .json(
            openAIError(`The model '${model}' does not exist.`, "invalid_request_error", "model_not_found"),
          );
      }

      const { messages: history, systemInstruction } =
        toSavedMessages(messages);
      if (!history.length) {
        return res
          .status(400)
          .json(openAIError("No user or assistant messages were provided."));
      }

      const pushId = crypto.randomUUID();
      const id = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
      const created = Math.floor(Date.now() / 1000);
      const savedPath = `/openai:${pushId}`;
      let ws: WebSocket | undefined;
      let finished = false;
      let timeout: NodeJS.Timeout | undefined;

      const sendChunk = (delta: Record<string, unknown>, finishReason = null) => {
        if (res.destroyed || res.writableEnded) return;
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta,
                logprobs: null,
                finish_reason: finishReason,
              },
            ],
          })}\n\n`,
        );
      };
      const fail = (message: string, status = 502) => {
        if (finished) return;
        finished = true;
        if (timeout) clearTimeout(timeout);
        if (stream) {
          if (!res.destroyed && !res.writableEnded) {
            res.write(
              `data: ${JSON.stringify(
                openAIError(message, "server_error"),
              )}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
          }
        } else if (!res.headersSent) {
          res.status(status).json(openAIError(message, "server_error"));
        }
        ws?.close();
        void savedMsg.delete(savedPath).catch(() => {});
      };

      try {
        await savedMsg.push(savedPath, history);
        const socketUrl = new URL("ws://127.0.0.1:38943/api/generate");
        socketUrl.searchParams.set("key", req.cowApiKey);
        socketUrl.searchParams.set("streamingResponse", "");
        socketUrl.searchParams.set("_readSavedMessages", `openai:${pushId}`);
        if (model !== "cow") socketUrl.searchParams.set("model", model);
        if (systemInstruction)
          socketUrl.searchParams.set("systemInstruction", systemInstruction);
        ws = new WebSocket(socketUrl);

        if (stream) {
          res.status(200).set({
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
          res.flushHeaders();
          sendChunk({ role: "assistant" });
        }

        timeout = setTimeout(
          () => {
            fail("The generation request timed out.", 504);
          },
          120_000,
        );
        res.on("close", () => {
          if (!res.writableEnded) {
            if (timeout) clearTimeout(timeout);
            ws?.close();
            void savedMsg.delete(savedPath).catch(() => {});
          }
        });
        ws.on("message", (data) => {
          if (finished) return;
          let event: Record<string, unknown>;
          try {
            const messageText = Array.isArray(data)
              ? Buffer.concat(data).toString("utf8")
              : Buffer.isBuffer(data)
                ? data.toString("utf8")
                : Buffer.from(data).toString("utf8");
            const parsed: unknown = JSON.parse(messageText);
            if (!isRecord(parsed)) throw new Error("Invalid event object.");
            event = parsed;
          } catch {
            fail("The generation service returned an invalid response.");
            return;
          }
          if (event.type === "welcome") {
            ws?.send("");
          } else if (event.type === "part" && stream) {
            sendChunk({
              content: typeof event.message === "string" ? event.message : "",
            });
          } else if (event.type === "end") {
            finished = true;
            if (timeout) clearTimeout(timeout);
            if (stream) {
              sendChunk({}, "stop");
              if (!res.destroyed && !res.writableEnded) {
                res.write("data: [DONE]\n\n");
                res.end();
              }
            } else if (!res.destroyed && !res.writableEnded) {
              res.json({
                id,
                object: "chat.completion",
                created,
                model,
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: typeof event.full === "string" ? event.full : "",
                    },
                    finish_reason: "stop",
                  },
                ],
              });
            }
            ws?.close();
            void savedMsg.delete(savedPath).catch(() => {});
          } else if (event.type === "limited") {
            fail(
              typeof event.message === "string" && event.message
                ? event.message
                : "Rate limit exceeded.",
              429,
            );
          } else if (event.type === "error") {
            fail(
              typeof event.message === "string" && event.message
                ? event.message
                : "Generation failed.",
            );
          }
        });
        ws.on("error", () => {
          fail("Could not connect to the CowAI generation service.");
        });
        ws.on("close", () => {
          if (!finished) fail("The generation connection closed unexpectedly.");
        });
      } catch (error) {
        fail(
          error instanceof Error ? error.message : "Could not start generation.",
          500,
        );
      }
    },
  );

  app.get("/api/oai/v1/models", checkApiKey, (_req, res) => {
    res.json({ object: "list", data: models });
  });
  app.get("/api/oai/v1/models/:id", checkApiKey, (req, res) => {
    const model = models.find((item) => item.id === req.params.id);
    if (!model) {
      return res
        .status(404)
        .json(
          openAIError(
            `The model '${req.params.id}' does not exist.`,
            "invalid_request_error",
            "model_not_found",
          ),
        );
    }
    res.json(model);
  });
  return app;
};
