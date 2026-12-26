/** xterm 貼上時真的送出的內容：換行一律變 CR；程式要求過貼上標記的話，前後各包一段。
 *  給把 xterm 換成替身的測試用；和真的 xterm 一不一樣，由 xtermPaste.test.ts 比對。 */
export function pasteAs(text: string, isBracketed: boolean): string {
  const lines = text.replace(/\r?\n/g, "\r");
  return isBracketed ? `\x1b[200~${lines}\x1b[201~` : lines;
}
