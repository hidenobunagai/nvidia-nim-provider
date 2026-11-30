import * as vscode from "vscode";
import { NvidiaNimChatMessage } from "../src/types";
import { convertMessages, convertTools, reasoningCache } from "../src/openai-conversion";
import { estimateMessagesTokens, estimateTokens } from "../src/tokenizer";
import { filterThinkTagsFromChunk } from "../src/utils";

describe("convertMessages", () => {
  it("converts user text message", () => {
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [new vscode.LanguageModelTextPart("Hello")],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toEqual<NvidiaNimChatMessage[]>([{ role: "user", content: "Hello" }]);
  });

  it("converts assistant text message", () => {
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.Assistant,
        content: [new vscode.LanguageModelTextPart("Hi there")],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toEqual<NvidiaNimChatMessage[]>([{ role: "assistant", content: "Hi there" }]);
  });

  it("converts system text message", () => {
    const messages = [
      {
        role: (vscode as any).LanguageModelChatMessageRole.System,
        content: [new vscode.LanguageModelTextPart("Be helpful")],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toEqual<NvidiaNimChatMessage[]>([{ role: "system", content: "Be helpful" }]);
  });

  it("handles empty messages", () => {
    const messages = [{ role: vscode.LanguageModelChatMessageRole.User, content: [] }];
    const result = convertMessages(messages as any);
    expect(result).toEqual<NvidiaNimChatMessage[]>([{ role: "user", content: "" }]);
  });

  it("converts image parts to image_url for vision-capable models", () => {
    const imageData = new Uint8Array([1, 2, 3]);
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [{ mimeType: "image/png", data: imageData }],
      },
    ];
    const result = convertMessages(messages as any, { supportsVision: true });
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("user");
    const content = result[0].content as Array<{ type: string; image_url?: { url: string } }>;
    expect(content[0].type).toBe("image_url");
    expect(content[0].image_url?.url).toMatch(/^data:image\/png;base64,/);
  });

  it("does not convert image parts when vision is not supported", () => {
    const imageData = new Uint8Array([1, 2, 3]);
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelTextPart("Describe this image"),
          { mimeType: "image/png", data: imageData },
        ],
      },
    ];
    const result = convertMessages(messages as any, { supportsVision: false });
    expect(result).toEqual<NvidiaNimChatMessage[]>([
      { role: "user", content: "Describe this image" },
    ]);
  });
});

describe("estimateTokens", () => {
  it("estimates tokens for ASCII text", () => {
    expect(estimateTokens("Hello world")).toBeGreaterThan(0);
  });

  it("counts CJK characters at ~1 token each", () => {
    const cjkText = "こんにちは世界";
    expect(estimateTokens(cjkText)).toBe(cjkText.length);
  });

  it("counts Latin characters at ~1/2 token each", () => {
    expect(estimateTokens("abcdefgh")).toBe(4);
  });

  it("returns 0 for empty text", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("counts supplementary-plane CJK ideographs at ~1 token each", () => {
    // U+20BB7 (𐮷) is a CJK Ext B ideograph: a surrogate pair in UTF-16, so a
    // BMP-only pattern misses it and it was counted at the Latin rate (1 token
    // for two characters instead of 1 per character).
    const text = "\u{20BB7}\u{20BB7}\u{20BB7}\u{20BB7}";
    expect(estimateTokens(text)).toBe(4);
  });
});

describe("estimateMessagesTokens", () => {
  it("estimates tokens for multiple messages", () => {
    const messages = [
      { content: [new vscode.LanguageModelTextPart("Hello")] },
      { content: [new vscode.LanguageModelTextPart("world")] },
    ];
    expect(estimateMessagesTokens(messages as any)).toBe(
      estimateTokens("Hello") + estimateTokens("world"),
    );
  });

  it("counts tool call name and JSON arguments", () => {
    const args = { city: "Tokyo" };
    const messages = [
      {
        content: [new vscode.LanguageModelToolCallPart("call_1", "get_weather", args)],
      },
    ];
    expect(estimateMessagesTokens(messages as any)).toBe(
      estimateTokens("get_weather") + estimateTokens(JSON.stringify(args)),
    );
  });

  it("counts tool result text", () => {
    const messages = [
      {
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            new vscode.LanguageModelTextPart("Sunny, 25C"),
          ]),
        ],
      },
    ];
    expect(estimateMessagesTokens(messages as any)).toBe(estimateTokens("Sunny, 25C"));
  });

  it("counts a large tool result that would bypass the context guard on text alone", () => {
    const longResult = "x".repeat(2000);
    const messages = [
      { content: [new vscode.LanguageModelTextPart("hi")] },
      {
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            new vscode.LanguageModelTextPart(longResult),
          ]),
        ],
      },
    ];
    expect(estimateMessagesTokens(messages as any)).toBe(
      estimateTokens("hi") + estimateTokens(longResult),
    );
    expect(estimateMessagesTokens(messages as any)).toBeGreaterThan(900);
  });

  it("counts structured tool result values via their JSON form", () => {
    const messages = [
      {
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            { value: { filePath: "/tmp/a.txt", content: "hello" } },
          ]),
        ],
      },
    ];
    expect(estimateMessagesTokens(messages as any)).toBeGreaterThan(0);
    expect(estimateMessagesTokens(messages as any)).toBe(
      estimateTokens(JSON.stringify({ filePath: "/tmp/a.txt", content: "hello" })),
    );
  });
});

describe("convertTools", () => {
  it("returns empty object when no tools", () => {
    const result = convertTools({ tools: [] } as any);
    expect(result).toEqual({});
  });

  it("converts VS Code tools to NVIDIA NIM format", () => {
    const result = convertTools({
      tools: [
        {
          name: "test_tool",
          description: "A test tool",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    } as any);
    expect(result.tools).toHaveLength(1);
    expect(result.tools?.[0].type).toBe("function");
    expect(result.tools?.[0].function.name).toBe("test_tool");
  });

  it("augments tool descriptions with required parameter guidance", () => {
    const result = convertTools({
      tools: [
        {
          name: "read_file",
          description: "Read a file from disk",
          inputSchema: {
            type: "object",
            properties: {
              filePath: { type: "string", description: "Absolute path to the file" },
              offset: { type: "number" },
            },
            required: ["filePath"],
          },
        },
      ],
    } as any);
    expect(result.tools).toHaveLength(1);
    const description = result.tools?.[0].function.description ?? "";
    expect(description).toContain("Required arguments");
    expect(description).toContain("filePath");
    expect(description).toContain("Return a valid JSON object");
  });

  it("includes enum choices for required string arguments", () => {
    const result = convertTools({
      tools: [
        {
          name: "memory",
          description: "Manage persistent memory",
          inputSchema: {
            type: "object",
            properties: {
              command: {
                type: "string",
                enum: ["view", "create", "str_replace", "insert", "delete", "rename"],
                description: "Memory operation to perform",
              },
              path: {
                type: "string",
                description: "Target memory path",
              },
            },
            required: ["command"],
          },
        },
      ],
    } as any);

    const description = result.tools?.[0].function.description ?? "";
    expect(description).toContain("command");
    expect(description).toContain("Required arguments");
    expect(description).toContain("Allowed values");
    expect(description).toContain("view");
    expect(description).toContain("create");
  });
});

describe("convertMessages with tools", () => {
  it("converts tool call parts", () => {
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.Assistant,
        content: [
          new vscode.LanguageModelTextPart("Let me check"),
          new vscode.LanguageModelToolCallPart("call_1", "get_weather", { city: "Tokyo" }),
        ],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("assistant");
    expect(result[0].reasoning_content).toBe(" ");
    expect(result[0].tool_calls).toHaveLength(1);
    expect(result[0].tool_calls?.[0].function.name).toBe("get_weather");
  });

  it("converts tool result parts", () => {
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            new vscode.LanguageModelTextPart("Sunny, 25C"),
          ]),
        ],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("tool");
    expect(result[0].tool_call_id).toBe("call_1");
    expect(result[0].content).toBe("Sunny, 25C");
  });

  it("converts structured tool result parts via value field", () => {
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            { value: { filePath: "/tmp/a.txt", content: "hello" } },
          ]),
        ],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("tool");
    expect(result[0].tool_call_id).toBe("call_1");
    expect(result[0].content).toContain("filePath");
    expect(result[0].content).toContain("/tmp/a.txt");
    expect(result[0].content).toContain("hello");
  });

  it("drops cache-control metadata from tool result parts", () => {
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            { mimeType: "cache_control", data: "ZXBoZW1lcmFs" },
            new vscode.LanguageModelTextPart("real result"),
          ]),
        ],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("tool");
    expect(result[0].content).toBe("real result");
  });

  it("decodes base64 json data parts in tool results", () => {
    const jsonBytes = Buffer.from(
      JSON.stringify({ filePath: "/tmp/a.txt", content: "hello" }),
      "utf8",
    );
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            { $mid: 24, mimeType: "application/json", data: jsonBytes.toString("base64") },
          ]),
        ],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("tool");
    expect(result[0].content).toContain("filePath");
    expect(result[0].content).toContain("/tmp/a.txt");
    expect(result[0].content).toContain("hello");
  });

  it("keeps plain text data strings unchanged even if they look like base64", () => {
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            { $mid: 24, mimeType: "text/plain", data: "eyJ9" },
          ]),
        ],
      },
    ];
    const result = convertMessages(messages as any);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("tool");
    expect(result[0].content).toBe("eyJ9");
  });

  it("truncates tool result content when maxToolResultChars is set", () => {
    const longContent = "a".repeat(100);
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            new vscode.LanguageModelTextPart(longContent),
          ]),
        ],
      },
    ];
    const result = convertMessages(messages as any, { maxToolResultChars: 50 });
    expect(result[0].content).toBe("a".repeat(50) + "…");
  });

  it("does not truncate when content is within limit", () => {
    const shortContent = "short content";
    const messages = [
      {
        role: vscode.LanguageModelChatMessageRole.User,
        content: [
          new vscode.LanguageModelToolResultPart("call_1", [
            new vscode.LanguageModelTextPart(shortContent),
          ]),
        ],
      },
    ];
    const result = convertMessages(messages as any, { maxToolResultChars: 100 });
    expect(result[0].content).toBe(shortContent);
  });
});

describe("filterThinkTagsFromChunk cross-chunk handling", () => {
  it("buffers partial open tag and resolves in next chunk", () => {
    const state = { insideThinkBlock: false, pendingText: "" };
    const result1 = filterThinkTagsFromChunk("hello <thin", state);
    expect(result1).toBe("hello ");

    const result2 = filterThinkTagsFromChunk("k>hidden</think> world", state);
    expect(result2).toBe(" world");
    expect(state.insideThinkBlock).toBe(false);
  });

  it("buffers partial close tag inside think block across chunks", () => {
    const state = { insideThinkBlock: true, pendingText: "" };
    const result1 = filterThinkTagsFromChunk("text </thin", state);
    expect(result1).toBe("");

    const result2 = filterThinkTagsFromChunk("k> visible", state);
    expect(result2).toBe(" visible");
    expect(state.insideThinkBlock).toBe(false);
  });

  it("buffers partial close tag starting with </ across chunks", () => {
    const state = { insideThinkBlock: true, pendingText: "" };
    const result1 = filterThinkTagsFromChunk("text </", state);
    expect(result1).toBe("");

    const result2 = filterThinkTagsFromChunk("think> visible", state);
    expect(result2).toBe(" visible");
    expect(state.insideThinkBlock).toBe(false);
  });
});

describe("reasoningCache LRU", () => {
  beforeEach(() => {
    reasoningCache.clear();
  });

  it("evicts the oldest entry when exceeding 50 entries", () => {
    for (let i = 0; i < 60; i += 1) {
      reasoningCache.set(`key-${i}`, `value-${i}`);
    }
    expect(reasoningCache.get("key-0")).toBeUndefined();
    expect(reasoningCache.get("key-59")).toBe("value-59");
  });

  it("refreshes recency on access", () => {
    // Fill to capacity with "old" as the least recently used entry
    for (let i = 0; i < 49; i += 1) {
      reasoningCache.set(`filler-${i}`, `value-${i}`);
    }
    reasoningCache.set("old", "value-old");
    // Access "old" so it becomes the most recently used
    reasoningCache.get("old");
    // Adding a new entry evicts the least recently used entry (filler-0)
    reasoningCache.set("new", "value-new");
    expect(reasoningCache.get("filler-0")).toBeUndefined();
    expect(reasoningCache.get("old")).toBe("value-old");
  });
});
