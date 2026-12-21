import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NexusChatProvider, useNexusChat } from "pages/nexus/components/ChatPanel";
import { deleteConversation, streamChat } from "pages/nexus/api";

vi.mock("pages/nexus/auth", () => ({}));
vi.mock("pages/nexus/components/ConfidentialityProofs", () => ({}));
vi.mock("components/ConfirmDialog", () => ({}));
vi.mock("pages/nexus/api", () => ({
  getNexusStatus: async () => ({ configured: true }),
  listNexusModels: async () => [{ id: "test" }],
  listChatHistory: async () => [],
  loadConversation: async () => ({ messages: [{ role: "user", content: "previous" }] }),
  deleteConversation: vi.fn(),
  smoothStream: (source: unknown) => source,
  streamChat: vi.fn(async function* ({ signal }: { signal: AbortSignal }) {
    yield { type: "confirm_required", id: "confirm" };
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  })
}));

describe("deleting a Nexus conversation", () => {
  let chat: ReturnType<typeof useNexusChat>;
  let renderer: ReactTestRenderer;
  let response: Promise<void>;

  function Probe() {
    chat = useNexusChat();
    return null;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    act(() => {
      renderer = create(
        <NexusChatProvider>
          <Probe />
        </NexusChatProvider>
      );
    });
    await act(async () => {
      await chat.initialize();
      await chat.openHistoryConversation("active");
    });
    await act(async () => {
      response = chat.send("hello");
    });
    expect(chat.pendingConfirm?.id).toBe("confirm");
  });

  afterEach(() => {
    act(() => renderer.unmount());
  });

  it("aborts the active stream and clears its confirmation", async () => {
    await act(async () => chat.removeHistoryConversation("active"));
    expect(vi.mocked(streamChat).mock.calls[0][0].signal?.aborted).toBe(true);
    await response;
    expect(chat.isRunning).toBe(false);
    expect(chat.pendingConfirm).toBeNull();
    expect(chat.messages).toEqual([]);
    expect(chat.conversationId).toBeNull();
  });

  it("keeps the active stream when deleting a different conversation", async () => {
    await act(async () => chat.removeHistoryConversation("other"));
    expect(vi.mocked(streamChat).mock.calls[0][0].signal?.aborted).toBe(false);
    expect(chat.pendingConfirm?.id).toBe("confirm");
  });

  it("preserves the conversation opened while deletion was pending", async () => {
    let finish!: () => void;
    vi.mocked(deleteConversation).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    const deletion = chat.removeHistoryConversation("active");
    await act(async () => chat.openHistoryConversation("other"));
    await act(async () => {
      finish();
      await deletion;
    });
    expect(chat.conversationId).toBe("other");
    expect(chat.messages).toHaveLength(1);
  });
});
