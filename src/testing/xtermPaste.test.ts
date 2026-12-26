// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { pasteAs } from "./xtermPaste";

/** 真的 xterm，沒有畫到畫面上：貼上只用得到它的 textarea。 */
async function realPaste(text: string, isBracketed: boolean): Promise<string> {
  const term = new Terminal({ allowProposedApi: true });
  (term as unknown as { _core: { textarea: HTMLTextAreaElement } })._core.textarea = document.createElement("textarea");
  let sent = "";
  term.onData((data) => { sent += data; });
  if (isBracketed) await new Promise<void>((resolve) => { term.write("\x1b[?2004h", resolve); });
  term.paste(text);
  return sent;
}

describe("替身的貼上和真的 xterm 一樣", () => {
  it.each([["單行", "ls"], ["LF", "a\nb"], ["CRLF", "a\r\nb"], ["中文與結尾換行", "第一行\n第二行\n"]])("%s", async (_name, text) => {
    for (const isBracketed of [true, false]) expect(await realPaste(text, isBracketed)).toBe(pasteAs(text, isBracketed));
  });
});
