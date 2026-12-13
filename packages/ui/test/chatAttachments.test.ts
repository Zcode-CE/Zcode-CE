import assert from "node:assert/strict";
import test from "node:test";
import {
  createChatComposerAttachment,
  isMediaChatComposerAttachment,
  isPdfChatComposerAttachment,
  OversizedInlineImageAttachmentError,
  prepareChatComposerAttachments,
  revokeChatComposerAttachment,
  serializeChatComposerAttachment,
} from "../src/lib/chatAttachments.js";
import { uploadComposerAttachment } from "../src/v4/composer/attachmentUpload.js";

test("同一草稿中图片、文档和视频共用十个名额，超出的文件不创建预览或进入预传", () => {
  const files = [
    new File(["a"], "a.png", { type: "image/png" }),
    new File(["b"], "b.pdf", { type: "application/pdf" }),
    new File(["c"], "c.mp4", { type: "video/mp4" }),
  ];
  const prepared = prepareChatComposerAttachments(8, files, (file) => {
    assert.notEqual(file.name, "c.mp4");
    return createChatComposerAttachment(file);
  });
  try {
    assert.deepEqual(
      prepared.map((item) => item.filename),
      ["a.png", "b.pdf"],
    );
    assert.equal(isMediaChatComposerAttachment(prepared[0]!), true);
    assert.equal(isPdfChatComposerAttachment(prepared[1]!), true);
    assert.deepEqual(
      prepareChatComposerAttachments(10, files, () => assert.fail()),
      [],
    );
    assert.deepEqual(
      prepareChatComposerAttachments(11, files, () => assert.fail()),
      [],
    );
  } finally {
    prepared.forEach(revokeChatComposerAttachment);
  }
});

test("桌面媒体保留可读预览，提交只携带本地引用；移除后释放预览", async () => {
  for (const [filename, mimeType] of [
    ["picture.png", "image/png"],
    ["clip.mp4", "video/mp4"],
    ["notes.pdf", "application/pdf"],
  ] as const) {
    const localPath = `/project/${filename}`;
    const attachment = createChatComposerAttachment(new File(["data"], filename), localPath);
    const { objectUrl } = attachment;
    assert.ok(objectUrl);
    try {
      assert.equal(await (await fetch(objectUrl)).text(), "data");
      const serialized = await serializeChatComposerAttachment(attachment);
      assert.equal("dataBase64" in serialized, false);
      const ref = await uploadComposerAttachment(async () => assert.fail(), "session", serialized);
      assert.deepEqual(ref, { ref: localPath, fileName: filename, mime: mimeType, bytes: 4 });
    } finally {
      revokeChatComposerAttachment(attachment);
    }
    await assert.rejects(fetch(objectUrl));
  }
});

test("TypeScript 与 MPEG-TS 扩展名冲突时不打开视频，Web 可上传源码且序列化会重新校正 MIME", async () => {
  for (const filename of ["app.ts", "module.MTS", "main.cts"]) {
    const text = "export const value = '示例';";
    const file = new File([text], filename, { type: "video/mp2t" });
    const attachment = createChatComposerAttachment(file);
    try {
      assert.equal(isMediaChatComposerAttachment(attachment), false);
      const serialized = await serializeChatComposerAttachment({
        ...attachment,
        mimeType: file.type,
      });
      assert.equal(serialized.kind, "file");
      assert.equal(serialized.textContent, text);
      const ref = await uploadComposerAttachment(
        async ({ dataBase64 }) => {
          assert.equal(Buffer.from(dataBase64, "base64").toString(), text);
          return { ref: "zcode-artifact://session/source" };
        },
        "session",
        serialized,
      );
      assert.equal(ref?.mime, attachment.mimeType);
      assert.equal(ref?.fileName, filename);
    } finally {
      revokeChatComposerAttachment(attachment);
    }
  }
});

test("附件名额不放宽无路径图片的单文件 20 MiB 上限", async () => {
  await assert.rejects(
    serializeChatComposerAttachment({
      id: "large-image",
      filename: "large.png",
      mimeType: "image/png",
      sizeBytes: 20 * 1024 * 1024 + 1,
    }),
    OversizedInlineImageAttachmentError,
  );
});
