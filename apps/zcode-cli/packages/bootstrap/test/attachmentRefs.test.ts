import assert from "node:assert/strict";
import test from "node:test";
import { commandPayloadSchemas } from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeApp } from "../src/app/types.js";
import { mapAttachmentRefsToTurnAttachments } from "../src/zcode-protocol-v4/commands/attachment-refs.js";

test("首发、排队和编辑都能把十个混合引用按原顺序交给运行时", async () => {
  const attachments = Array.from({ length: 10 }, (_, index) => {
    const [extension, mime] = [
      ["png", "image/png"],
      ["pdf", "application/pdf"],
      ["mp4", "video/mp4"],
      ["txt", "text/plain"],
    ][index % 4]!;
    const fileName = `${index}.${extension}`;
    return {
      ref: index < 4 ? `/workspace/${fileName}` : `zcode-artifact://session/${fileName}`,
      fileName,
      mime,
      bytes: 4,
    };
  });
  const input = { text: "", attachments };
  const first = commandPayloadSchemas.createSession.parse({ workspaceId: "ws", firstInput: input });
  const send = commandPayloadSchemas.sendText.parse(input);
  const queue = commandPayloadSchemas.sendText.parse({ ...input, requestedDelivery: "queue" });
  const edit = commandPayloadSchemas.editUserQuery.parse({
    target: { rowId: 1, entityId: "message" },
    newText: "",
    attachments,
  });
  const app = {
    readToolResultArtifact: async (ref: string) => {
      assert.equal(ref, "zcode-artifact://session/7.txt");
      return { content: "data:text/plain;base64,dGVzdA==" };
    },
  } as ZCodeApp;
  for (const payload of [first.firstInput, send, queue, edit]) {
    const turn = await mapAttachmentRefsToTurnAttachments(app, payload?.attachments);
    assert.deepEqual(turn?.map((part) => part.filename), attachments.map((entry) => entry.fileName));
    assert.equal(turn?.[0]?.path, "/workspace/0.png");
    assert.equal(turn?.[7]?.content, "test");
    assert.equal(turn?.[8]?.type, "image");
    assert.equal(turn?.[8]?.content, "zcode-artifact://session/8.png");
    assert.equal(turn?.[9]?.type, "pdf");
    assert.equal(turn?.[9]?.content, "zcode-artifact://session/9.pdf");
  }
});
