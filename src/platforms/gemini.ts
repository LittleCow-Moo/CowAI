import dotenv from "dotenv";
import {
  Content,
  FunctionResponse,
  GoogleGenAI,
  HttpOptions,
  Part,
  ThinkingLevel,
} from "@google/genai";
import cow from "./../utils/cow.js";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { createServer } from "node:http";
import express from "express";
import { JsonDB, Config } from "node-json-db";
import moment from "moment";
import fs from "node:fs";
import registerOpenAI from "./openai.js";
import { CowModels } from "../types/cow.js";
import { streamOpenAICompletion } from "./openai-compatible.js";

dotenv.config({ quiet: true });

const DEFAULT_OPENAI_MODEL = "gpt-6-luna";
const DEFAULT_OPENAI_MATH_MODEL = "gpt-6.2-sol";

type SessionWebSocket = WebSocket & {
  streamingResponse: boolean;
  key: string;
  messages: Content[];
  asked: string[];
  model: string;
  systemInstruction: string;
};

var db = new JsonDB(new Config("rateLimit", true, true));
var savedMsg = new JsonDB(new Config("savedMessages", true, true));
if (!fs.existsSync("images/")) fs.mkdirSync("images");
db.push(`/max/${process.env.ADMIN_KEY}`, "infinity");

const requestOptions = (
  process.env.CUSTOM_BASE_URL
    ? { baseUrl: process.env.CUSTOM_BASE_URL }
    : process.env.ENABLE_AI_GATEWAY == "true"
      ? {
          baseUrl: `https://gateway.ai.cloudflare.com/v1/${process.env.AI_GATEWAY}/google-ai-studio`,
          headers:
            String(process.env.AI_GATEWAY_TOKEN || "") != ""
              ? {
                  "cf-aig-authorization": `Bearer ${process.env.AI_GATEWAY_TOKEN}`,
                }
              : {},
        }
      : {}
) satisfies HttpOptions;

const provider = (process.env.AI_PROVIDER || "gemini").toLowerCase();
if (provider !== "gemini" && provider !== "openai") {
  throw new Error("AI_PROVIDER must be either 'gemini' or 'openai'.");
}
const genAI =
  provider === "gemini"
    ? new GoogleGenAI({ apiKey: process.env.KEY })
    : undefined;
var models: CowModels = {
  cow: {
    name: "gemini-3.5-flash-lite",
    config: {
      systemInstruction: cow.prompt.replaceAll(
        "{time}",
        moment().format("yyyy年MM月DD日 HH:mm:ss"),
      ),
      stopSequences: [
        "https://storage.googleapis.com",
        "https://i.imgur.com",
        "https://i.ibb.co",
      ],
      tools: cow.tools,
      safetySettings: cow.safetySettings,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.MINIMAL,
      },
      httpOptions: requestOptions,
    },
  },
  mathcow: {
    name: "gemini-4-hydrogen",
    config: {
      systemInstruction: cow.mathPrompt.replaceAll(
        "{time}",
        moment().format("yyyy年MM月DD日 HH:mm:ss"),
      ),
      safetySettings: cow.safetySettings,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.LOW, // To control TTFT
      },
      httpOptions: requestOptions,
    },
  },
};
const enabledModels = ["cow", "mathcow"];
const apiLinkRegex = new RegExp(
  `https:\\/\\/${process.env.API_DOMAIN.replaceAll(
    ".",
    "\\.",
  )}\\/api\\/images\\/[0-9a-f]{1,}\\.webp`,
  "gm",
);

const debug = true;
const memory = 5;
const hasFunctionCall = (message: Content) =>
  message?.role === "model" &&
  Array.isArray(message.parts) &&
  message.parts.some((part) => part?.functionCall);
const hasFunctionResponse = (message: Content) =>
  message?.role === "user" &&
  Array.isArray(message.parts) &&
  message.parts.some((part) => part?.functionResponse);

const hasValidContent = (part: Part) =>
  part &&
  ((typeof part.text === "string" && part.text.trim().length > 0) ||
    part.inlineData ||
    part.functionCall ||
    part.functionResponse);

// Final guard before sending to Gemini API.
// Gemini is strict about role ordering and function call/response pairing.
const sanitizeGeminiContents = (messages: Content[]) => {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const normalized = [];
  for (const turn of messages) {
    if (!turn || (turn.role !== "user" && turn.role !== "model")) continue;
    if (!Array.isArray(turn.parts) || turn.parts.length === 0) continue;

    const filteredParts = turn.parts.filter(hasValidContent);
    if (filteredParts.length === 0) continue;
    const cleaned = { role: turn.role, parts: filteredParts };

    const prev = normalized[normalized.length - 1];
    if (!prev) {
      // Conversation cannot start with model/functionResponse.
      if (cleaned.role !== "user" || hasFunctionResponse(cleaned)) continue;
      normalized.push(cleaned);
      continue;
    }

    // Must alternate roles.
    if (prev.role === cleaned.role) continue;

    // user functionResponse must immediately follow model functionCall.
    if (hasFunctionResponse(cleaned) && !hasFunctionCall(prev)) continue;

    // model functionCall must follow a user turn.
    if (hasFunctionCall(cleaned) && prev.role !== "user") continue;

    normalized.push(cleaned);
  }
  return normalized;
};

// Builds a Gemini-safe history window that keeps functionCall/functionResponse order valid.
const buildSafeContentsWindow = (messages: Content[], limit: number) => {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  let start = messages.length;
  let nonFunctionTurns = 0;
  while (start > 0) {
    const prevIndex = start - 1;
    const turn = messages[prevIndex];
    const isFunctionTurn = hasFunctionCall(turn) || hasFunctionResponse(turn);
    if (!isFunctionTurn) {
      if (nonFunctionTurns >= limit) break;
      nonFunctionTurns++;
    }
    start = prevIndex;
    while (
      start > 0 &&
      hasFunctionResponse(messages[start]) &&
      hasFunctionCall(messages[start - 1])
    ) {
      start--;
    }
    while (start > 0 && hasFunctionCall(messages[start])) {
      const beforeCall = messages[start - 1];
      if (beforeCall?.role !== "user") break;
      start--;
    }
  }
  const contents = messages.slice(start);
  const normalized = [];
  for (const turn of contents) {
    const prev = normalized[normalized.length - 1];
    if (normalized.length === 0) {
      if (turn?.role !== "user" || hasFunctionResponse(turn)) continue;
      normalized.push(turn);
      continue;
    }
    if (prev.role === turn.role) continue;
    if (hasFunctionResponse(turn)) {
      if (!hasFunctionCall(prev)) continue;
    }
    if (hasFunctionCall(turn) && prev.role !== "user") continue;
    normalized.push(turn);
  }
  return normalized;
};
const wss = new WebSocketServer({ noServer: true });
const app = express();
var allowedKeys: string[] = [];
(async () => {
  allowedKeys = [
    ...new Set(
      [
        ...(await db.getObjectDefault("/keys", [])),
        process.env.ADMIN_KEY,
      ].filter(Boolean),
    ),
  ];
})();
if (process.env.ENABLE_OPENAI == "true") {
  registerOpenAI(app);
}

wss.on("connection", (ws: SessionWebSocket) => {
  console.log("[System] Connection");
  const streaming = ws.streamingResponse;
  ws.send(JSON.stringify({ type: "welcome", message: "Connected." }));
  ws.on("message", async (message) => {
    const used = await db.getObjectDefault(`/used/${ws.key}`, 0);
    const max = await db.getObjectDefault(`/max/${ws.key}`, 50);
    if (used >= max) {
      return ws.send(
        JSON.stringify({
          type: "limited",
          message: "Daily message limit exceeded.",
        }),
      );
    }
    await db.push(`/used/${ws.key}`, used + 1);
    var prompt = message.toString();
    ws.send(JSON.stringify({ type: "confirm", message: prompt }));
    var full = "";
    (async () => {
      if (prompt != "") {
        console.log(`[User] ${prompt}`);
        var inlineData = [];
        const attachment =
          /(https?:\/\/[a-zA-Z0-9%\/._-]*\.(?:png|jpeg|jpg|webp|heic|heif|wav|mp3|aiff|aac|ogg|flac|mpeg|x-wav)(?:\?[a-zA-Z0-9%=&]*|))/im.exec(
            prompt,
          );
        fetchAttachment: if (attachment && attachment[0]) {
          const response = await fetch(attachment[0]);
          const arrayBuffer = await response.arrayBuffer();
          const data = Buffer.from(arrayBuffer).toString("base64");
          var mime = response.headers.get("content-type");
          if (!mime) break fetchAttachment;
          if (cow.supportedMime.indexOf(mime) == -1) break fetchAttachment;
          if (mime == "audio/mpeg") mime = "audio/mp3";
          if (mime == "audio/x-wav") mime = "audio/wav";
          prompt = prompt.replace(attachment[0], "");
          inlineData.push({
            inlineData: {
              mimeType: mime,
              data,
            },
          });
        }
        ws.asked.push(prompt);
        ws.messages.push({
          role: "user",
          parts: [
            {
              text: prompt,
            },
            ...inlineData,
          ],
        });
      } else {
        console.log("[User] (empty prompt)");
      }
      ws.messages = await Promise.all(
        ws.messages.map(async (msg) => {
          var parts = msg.parts;
          parts = await Promise.all(
            parts.map((part) => {
              if (!part.text) return part;
              return { text: part.text.replaceAll(apiLinkRegex, "") };
            }),
          );
          return { role: msg.role, parts };
        }),
      );
      var first = true;
      var memoryThisTurn = memory;
      var currentModelName = ws.model;
      const run = async () => {
        var currentModel = models[currentModelName];
        var contents: Content[] = buildSafeContentsWindow(
          ws.messages,
          memoryThisTurn,
        );
        if (contents.length === 0) {
          let latestUserMessage = null;
          const wsMessagesLength = ws.messages.length;
          for (let i = wsMessagesLength - 1; i >= 0; i--) {
            if (
              ws.messages[i].role === "user" &&
              !hasFunctionResponse(ws.messages[i]) &&
              ws.messages[i].parts.some(hasValidContent)
            ) {
              latestUserMessage = ws.messages[i];
              break;
            }
          }
          if (latestUserMessage) {
            contents = [latestUserMessage];
          } else {
            for (let i = wsMessagesLength - 1; i >= 1; i--) {
              if (
                hasFunctionResponse(ws.messages[i]) &&
                hasFunctionCall(ws.messages[i - 1])
              ) {
                contents = [ws.messages[i - 1], ws.messages[i]];
                break;
              }
            }
          }
          if (contents.length === 0) {
            throw new Error("No valid user turn found for Gemini request.");
          }
        }
        // Final sanitization pass to avoid INVALID_ARGUMENT from malformed history.
        contents = sanitizeGeminiContents(contents);
        if (contents.length === 0) {
          throw new Error("No valid Gemini contents after sanitization.");
        }
        console.log("[System] Current model:", currentModelName);
        let result;
        try {
          const systemPrompt = [
            currentModel.config.systemInstruction,
            ws.systemInstruction,
          ]
            .filter((value) => typeof value === "string" && value.trim())
            .join("\n\n");
          if (provider === "openai") {
            result = streamOpenAICompletion({
              baseUrl:
                process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
              apiKey: process.env.OPENAI_API_KEY,
              model:
                currentModelName === "mathcow"
                  ? process.env.OPENAI_MATH_MODEL || DEFAULT_OPENAI_MATH_MODEL
                  : process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
              systemPrompt,
              contents,
              tools: currentModelName === "cow" ? cow.tools : [],
            });
          } else {
            if (!genAI) throw new Error("Gemini provider is not configured.");
            result = await genAI.models.generateContentStream({
              model: currentModel.name,
              config: {
                ...currentModel.config,
                systemInstruction: systemPrompt,
              },
              contents,
            });
          }
        } catch (err) {
          console.error(`[System] ${provider} request failed:`, {
            status: err?.status,
            model:
              provider === "openai"
                ? process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL
                : currentModel.name,
            contentsLength: contents.length,
            contentsPreview: contents.slice(-4).map((m) => ({
              role: m.role,
              hasFunctionCall: hasFunctionCall(m),
              hasFunctionResponse: hasFunctionResponse(m),
              partsCount: Array.isArray(m.parts) ? m.parts.length : 0,
            })),
          });
          throw err;
        }

        var calls = [];
        var message = "";
        process.stdout.write("[Cow] ");
        for await (const item of result) {
          let part: {
            text?: string;
            functionCall?: Record<string, unknown>;
            thoughtSignature?: string;
          };
          if (provider === "openai") {
            part = item as typeof part;
          } else {
            if (!item.candidates) continue;
            if (!item.candidates[0].content) continue;
            if (!item.candidates[0].content.parts) continue;
            part = item.candidates[0].content.parts[0] as typeof part;
          }
          if (!part) continue;
          if (part.functionCall) {
            const callPart: Part = { functionCall: part.functionCall };
            if (part.thoughtSignature) {
              callPart.thoughtSignature = part.thoughtSignature;
            }
            calls.push(callPart);
          }
          if (!part.text) continue;
          var callsFix = cow.utils.toolCallFix(part.text || "");
          if (callsFix.calls[0]) {
            for (const call of callsFix.calls) {
              calls.push({ functionCall: call });
              part.text = callsFix.replaced;
            }
          }
          process.stdout.write(part.text || "");
          message += part.text || "";
          full += part.text || "";
          streaming
            ? ws.send(
                JSON.stringify({
                  type: "part",
                  message: part.text,
                  full,
                  first,
                }),
              )
            : null;
          if (first == true) first = false;
        }
        if (message != "") {
          ws.messages.push({
            role: "model",
            parts: [
              {
                text: message,
              },
              ...calls,
            ],
          });
          ws.send(JSON.stringify({ type: "response", message, full }));
        } else {
          ws.messages.push({
            role: "model",
            parts: calls,
          });
        }
        if (calls[0]) {
          memoryThisTurn++;
          var functionResponses = [];
          for (const call of calls) {
            if (!call.functionCall.name) continue;
            console.log();
            debug
              ? console.log(`[System] Function call received:`, call)
              : null;
            ws.send(
              JSON.stringify({
                type: "function",
                call,
                message: "Function call received.",
              }),
            );
            var functionResponse: FunctionResponse;
            if (["CallMathCow"].indexOf(call.functionCall.name) != -1) {
              console.log("[System] Model decided to use MathCow");
              calls = [];
              currentModelName = "mathcow";
              ws.messages.pop();
              await run();
              return;
            } else {
              const functionName = call.functionCall
                .name as keyof typeof cow.functions;
              functionResponse = await cow.functions[functionName](
                call.functionCall.args,
              );
            }
            debug
              ? console.log(
                  `[System] ${call.functionCall.name} result:`,
                  functionResponse.response,
                )
              : null;
            ws.send(
              JSON.stringify({
                type: "functionResponse",
                functionResponse,
              }),
            );
            functionResponses.push({ functionResponse });
          }
          ws.messages.push({
            role: "user",
            parts: functionResponses,
          });
          calls = [];
          await run();
        }
      };
      await run();
      console.log();
      console.log("[System] This is the end of the chat.");
      ws.send(JSON.stringify({ type: "end", message: "All done!", full }));
    })().catch(async (e) => {
      console.error("[System] Error occurred:", e);
      await db.push(`/used/${ws.key}`, used);
      ws.send(JSON.stringify({ type: "error", message: e.toString() }));
    });
  });
});

wss.on("close", () => {
  console.log("[System] Disconnection");
});

app.get("/", (req, res) => {
  res.send("Hello, world!");
});

app.get("/api/usage", async (req, res) => {
  if (!req.query.key)
    return res.status(401).json({
      type: "error",
      message: "Please provide a key to lookup usage info.",
    });
  if (!allowedKeys.includes(String(req.query.key)))
    return res.status(401).json({ type: "error", message: "Key not found." });
  const used = await db.getObjectDefault(`/used/${req.query.key}`, 0);
  const max = await db.getObjectDefault(`/max/${req.query.key}`, 50);
  res.json({ type: "usage", used, max });
});

app.get("/api/waste", async (req, res) => {
  if (!req.query.key)
    return res.status(401).json({
      type: "error",
      message: "Please provide a key to waste a use.",
    });
  const used = await db.getObjectDefault(`/used/${req.query.key}`, 0);
  const max = await db.getObjectDefault(`/max/${req.query.key}`, 50);
  if (used >= max) {
    return res.status(429).json({
      type: "limited",
      message: "Daily message limit exceeded.",
    });
  }
  await db.push(`/used/${req.query.key}`, used + 1);
  res.json({ type: "response", message: "Successfully wasted a use." });
});

app.get("/api/images/:id.:ext", (req, res) => {
  const imagePath = `images/${req.params.id}.webp`;
  if (!fs.existsSync(imagePath))
    return res.status(404).json({ type: "error", message: "Image not found." });
  res.sendFile(`${process.cwd()}/${imagePath}`);
});

app.get("/api/images/qr/:id.:ext", (req, res) => {
  const imagePath = `images/qr/${req.params.id}.webp`;
  if (!fs.existsSync(imagePath))
    return res
      .status(404)
      .json({ type: "error", message: "QR Code not found." });
  res.sendFile(`${process.cwd()}/${imagePath}`);
});

const server = createServer(app);

server.on("upgrade", (request, socket, head) => {
  let url = new URL(request.url || "/", "http://localhost");
  if (url.pathname != "/api/generate") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }
  const queryValue = (key: string): string | undefined =>
    url.searchParams.has(key) ? url.searchParams.get(key) || "" : undefined;
  const apiKey = queryValue("key");
  if (
    !apiKey ||
    (apiKey !== process.env.ADMIN_KEY && !allowedKeys.includes(apiKey))
  ) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  const requestedModel = queryValue("model");
  if (requestedModel && !enabledModels.includes(requestedModel)) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, async (client) => {
    const ws = client as SessionWebSocket;
    ws.streamingResponse = url.searchParams.has("streamingResponse");
    ws.key = queryValue("key") || "";
    ws.messages = queryValue("messages")
      ? JSON.parse(queryValue("messages") || "")
      : [];
    if (queryValue("_readSavedMessages")) {
      await savedMsg.reload();
      ws.messages = await savedMsg.getObject(
        `/${queryValue("_readSavedMessages") || ""}`,
      );
    }
    ws.asked = [];
    ws.model = queryValue("model") || "cow";
    ws.systemInstruction = queryValue("systemInstruction") || "";
    (
      wss as unknown as {
        emit: (event: string, socket: SessionWebSocket) => boolean;
      }
    ).emit("connection", ws);
  });
});

server.listen(38943);

process.on("uncaughtException", (e) => {
  console.error("[System] Error occurred:", e);
});

const dbCleanup = async () => {
  const nowDate = moment().format("yyyy-MM-DD");
  try {
    savedMsg.reload();
    await savedMsg.delete("/");
  } catch (e) {}
  var dbDate;
  try {
    dbDate = await db.getData("/date");
  } catch (e) {
    await db.push("/date", nowDate);
  }
  if (dbDate != nowDate) {
    try {
      await db.delete("/used");
    } catch (e) {
      console.log(e);
    } finally {
      console.log("[System] Cleanup completed.");
      await db.push("/date", nowDate);
    }
  }
};

void dbCleanup();
setInterval(dbCleanup, 60000);
