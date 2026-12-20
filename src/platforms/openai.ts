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

const getTextAndImages = (content: unknown) => {
  if (typeof content === "string") return { text: content, inlineData: [] };
  if (!Array.isArray(content)) return { text: "", inlineData: [] };

  const text: string[] = [];
  const inlineData: Array<{
    inlineData: { mimeType: string; data: string };
  }> = [];
  for (const part of content) {
    if (part?.type === "text" && typeof part.text === "string") {
      text.push(part.text);
    } else if (
      part?.type === "image_url" &&
      typeof part.image_url?.url === "string"
    ) {
      const url = part.image_url.url;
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

const toSavedMessages = (messages: any[]) => {
  const toolNames = new Map<string, string>();
  const saved = [];
  const systemInstructions: string[] = [];

  for (const message of messages) {
    if (!message || typeof message.role !== "string") continue;
    const role = message.role;
    const { text, inlineData } = getTextAndImages(message.content);

    if (role === "system" || role === "developer") {
      if (text.trim()) systemInstructions.push(text);
      continue;
    }
    if (role === "assistant") {
      const parts: any[] = [];
      if (text) parts.push({ text });
      for (const call of message.tool_calls || []) {
        const name = call?.function?.name;
        if (!name) continue;
        if (call.id) toolNames.set(call.id, name);
        let args = {};
        try {
          args =
            typeof call.function.arguments === "string"
              ? JSON.parse(call.function.arguments)
              : call.function.arguments || {};
        } catch {
          args = {};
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
        message.name || toolNames.get(message.tool_call_id) || "Tool";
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
          () => fail("The generation request timed out.", 504),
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
          let event: any;
          try {
            event = JSON.parse(data.toString());
          } catch {
            return fail("The generation service returned an invalid response.");
          }
          if (event.type === "welcome") {
            ws?.send("");
          } else if (event.type === "part" && stream) {
            sendChunk({ content: event.message || "" });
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
                      content: event.full || "",
                    },
                    finish_reason: "stop",
                  },
                ],
              });
            }
            ws?.close();
            void savedMsg.delete(savedPath).catch(() => {});
          } else if (event.type === "limited") {
            fail(event.message || "Rate limit exceeded.", 429);
          } else if (event.type === "error") {
            fail(event.message || "Generation failed.");
          }
        });
        ws.on("error", () =>
          fail("Could not connect to the CowAI generation service."),
        );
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
