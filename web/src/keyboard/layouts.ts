export type Layer = "letters" | "symbols" | "functions";
export type Key = readonly [label: string | null, usage: number | Layer | "undo", units?: number, shifted?: string];
export type GridKey = readonly [label: string, usage: number, column: string | number, row: string | number];
export const modifiers: readonly Key[] = [["Ctrl", 224], ["Shift", 225], ["Alt / ⌥", 226], ["Win / ⌘", 227]];
const letters = (row: string): Key[] => Array.from(row, (label) => [label, label.charCodeAt(0) - 65 + 4]);
const digits = (): Key[] => Array.from("1234567890", (label, index) => [label, 30 + index, 1, "!@#$%^&*()"[index]]);
const functionRow: Key[] = [["Esc", 41], [null, 0, 1]];
for (let index = 0; index < 12; index++) {
  functionRow.push([`F${index + 1}`, 58 + index]);
  if (index === 3 || index === 7) functionRow.push([null, 0, 0.5]);
}
export const mainRows: readonly (readonly Key[])[] = [
  functionRow,
  [["`", 53, 1, "~"], ...digits(), ["-", 45, 1, "_"], ["=", 46, 1, "+"], ["⌫", 42, 2]],
  [["Tab", 43, 1.5], ...letters("QWERTYUIOP"), ["[", 47, 1, "{"], ["]", 48, 1, "}"], ["\\", 49, 1.5, "|"]],
  [["Caps", 57, 1.75], ...letters("ASDFGHJKL"), [";", 51, 1, ":"], ["'", 52, 1, '"'], ["Enter ↵", 40, 2.25]],
  [["Shift", 225, 2.25], ...letters("ZXCVBNM"), [",", 54, 1, "<"], [".", 55, 1, ">"], ["/", 56, 1, "?"], ["Shift", 229, 2.75]],
  [["Ctrl", 224, 1.25], ["Win/⌘", 227, 1.25], ["Alt", 226, 1.25], ["Space", 44, 6.25], ["Alt", 230, 1.25], ["Win/⌘", 231, 1.25], ["Menu", 101, 1.25], ["Ctrl", 228, 1.25]],
];
export const navigation: readonly GridKey[] = [
  ["Ins", 73, 1, 1], ["Home", 74, 2, 1], ["PgUp", 75, 3, 1],
  ["Del", 76, 1, 2], ["End", 77, 2, 2], ["PgDn", 78, 3, 2],
  ["↑", 82, 2, 4], ["←", 80, 1, 5], ["↓", 81, 2, 5], ["→", 79, 3, 5],
];
export const numpad: readonly GridKey[] = [
  ["Num", 83, "1", "1"], ["/", 84, "2", "1"], ["*", 85, "3", "1"], ["−", 86, "4", "1"],
  ["7", 95, "1", "2"], ["8", 96, "2", "2"], ["9", 97, "3", "2"], ["+", 87, "4", "2 / span 2"],
  ["4", 92, "1", "3"], ["5", 93, "2", "3"], ["6", 94, "3", "3"],
  ["1", 89, "1", "4"], ["2", 90, "2", "4"], ["3", 91, "3", "4"], ["Enter", 88, "4", "4 / span 2"],
  ["0", 98, "1 / span 2", "5"], [".", 99, "3", "5"],
];
export const mobileTools: readonly Key[] = [
  ["Esc", 41, 1.25], ["Tab", 43, 1.25], ["Ctrl", 224, 1.5],
  ["Alt", 226, 1.25], ["Win/⌘", 227, 1.75], ["撤销", "undo", 1.5], ["Fn", "functions", 1.5],
];
const bottom = (label: string, layer: Layer): Key[] => [
  [label, layer, 1.5], [",", 54], ["空格", 44, 4], [".", 55], ["回车", 40, 2.5],
];
const functions = (offset: number): Key[] => Array.from({ length: 6 }, (_, index) => [
  `F${offset + index + 1}`, 58 + offset + index, index === 0 || index === 5 ? 1.5 : 1.75,
]);
export const mobilePages: readonly (readonly [Layer, string, readonly (readonly Key[])[]])[] = [
  ["letters", "字母键盘", [
    letters("QWERTYUIOP"),
    [[null, 0, 0.5], ...letters("ASDFGHJKL"), [null, 0, 0.5]],
    [["⇧", 225, 1.5], ...letters("ZXCVBNM"), ["⌫", 42, 1.5]],
    bottom("123", "symbols"),
  ]],
  ["symbols", "数字和符号", [
    digits(),
    [["-", 45, 1, "_"], ["=", 46, 1, "+"], ["[", 47, 1, "{"], ["]", 48, 1, "}"], ["\\", 49, 1, "|"],
      [";", 51, 1, ":"], ["'", 52, 1, '"'], ["`", 53, 1, "~"], [",", 54, 1, "<"], [".", 55, 1, ">"]],
    [["⇧", 225, 1.5], ["Caps", 57, 1.5], ["/", 56, 1.5, "?"], ["←", 80, 1.5], ["→", 79, 1.5], ["⌫", 42, 2.5]],
    bottom("ABC", "letters"),
  ]],
  ["functions", "功能和导航键", [
    functions(0),
    functions(6),
    [["Ins", 73, 1.5], ["Home", 74, 1.75], ["PgUp", 75, 1.75], ["PgDn", 78, 1.75], ["End", 77, 1.75], ["Del", 76, 1.5]],
    [["ABC", "letters", 1.5], ["←", 80, 1.5], ["↑", 82, 1.5], ["↓", 81, 1.5], ["→", 79, 1.5], ["回车", 40, 2.5]],
  ]],
];
