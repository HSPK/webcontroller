export const MAX_TEXT_BYTES = 16 * 1024;
export const OPCODE = Object.freeze({
  down: 1, up: 2, text: 3, release: 4, heartbeat: 5, chord: 6,
  move: 7, "mouse-down": 8, "mouse-up": 9, scroll: 10, click: 11,
});
export type Platform = "macos" | "windows";
export type Delta = [number, number];
export interface CommandValues {
  down: number;
  up: number;
  text: string;
  release: undefined;
  heartbeat: undefined;
  chord: readonly number[];
  move: Delta;
  "mouse-down": number;
  "mouse-up": number;
  scroll: Delta;
  click: Delta;
}
export type CommandKind = keyof CommandValues;
export type EmptyKind = "release" | "heartbeat";
export type PointerKind = "move" | "scroll" | "mouse-down" | "mouse-up" | "click";
export type PointerSender = <K extends PointerKind>(kind: K, value: CommandValues[K]) => Promise<unknown>;
const encoder = new TextEncoder();

export function supportedKey(key: unknown): key is number {
  return typeof key === "number" && Number.isInteger(key) && (
    (key >= 0x04 && key <= 0x45) || (key >= 0x49 && key <= 0x63)
    || key === 0x65 || key === 0x80 || key === 0x81 || (key >= 0xe0 && key <= 0xe7)
  );
}

function numbers(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "number");
}

function validDelta(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 4096;
}

function validButton(value: unknown): value is number {
  return value === 1 || value === 2 || value === 3;
}

interface FrameScratch {
  frames: Partial<Record<number, Uint8Array>>;
  view: DataView;
}

// Each returned frame may be overwritten by the next call. Use only for synchronous WebSocket.send.
export function createFrameEncoder(): typeof encodeFrame {
  const buffer = new Uint8Array(10);
  const scratch = {
    frames: { 0: buffer.subarray(0, 6), 1: buffer.subarray(0, 7), 2: buffer.subarray(0, 8), 4: buffer },
    view: new DataView(buffer.buffer),
  };
  return (sequence, kind, value) => encode(sequence, kind, value, scratch);
}

export function encodeFrame(sequence: number, kind: string, value?: unknown): Uint8Array {
  return encode(sequence, kind, value);
}

function encode(sequence: number, kind: string, value: unknown, scratch?: FrameScratch): Uint8Array {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 0xffffffff) {
    throw new Error("消息序号已耗尽，请重新连接");
  }
  if (!Object.hasOwn(OPCODE, kind)) throw new Error("不支持的输入命令");
  const opcode = OPCODE[kind as CommandKind];
  let payloadLength = 0;
  let payload: number | readonly number[] | Uint8Array | undefined;
  if (kind === "down" || kind === "up") {
    if (!supportedKey(value)) throw new Error("不支持的按键");
    payload = value;
    payloadLength = 2;
  } else if (kind === "text") {
    if (typeof value !== "string" || !value || value.includes("\0")) throw new Error("文本为空或包含 NUL");
    payload = encoder.encode(value);
    if (payload.length > MAX_TEXT_BYTES) throw new Error("单次文本不能超过 16384 字节");
    payloadLength = payload.length;
  } else if (kind === "chord") {
    if (!numbers(value) || value.length < 1 || value.length > 8
        || new Set(value).size !== value.length || !value.every(supportedKey)) {
      throw new Error("无效的组合键");
    }
    payload = value;
    payloadLength = value.length * 2;
  } else if (kind === "move" || kind === "scroll") {
    if (!Array.isArray(value) || value.length !== 2 || !validDelta(value[0]) || !validDelta(value[1])) {
      throw new Error("无效的鼠标位移");
    }
    payload = value;
    payloadLength = 4;
  } else if (kind === "mouse-down" || kind === "mouse-up") {
    if (!validButton(value)) throw new Error("无效的鼠标按键");
    payload = value;
    payloadLength = 1;
  } else if (kind === "click") {
    if (!Array.isArray(value) || value.length !== 2 || !validButton(value[0]) || (value[1] !== 1 && value[1] !== 2)) {
      throw new Error("无效的鼠标点击");
    }
    payload = value;
    payloadLength = 2;
  }
  const reusable = kind === "text" || kind === "chord" ? undefined : scratch?.frames[payloadLength];
  const frame = reusable ?? new Uint8Array(6 + payloadLength);
  const view = reusable ? scratch!.view : new DataView(frame.buffer);
  frame[0] = 1;
  frame[1] = opcode;
  view.setUint32(2, sequence, true);
  if (typeof payload === "number") {
    if (kind === "down" || kind === "up") view.setUint16(6, payload, true);
    else frame[6] = payload;
  } else if (payload instanceof Uint8Array) frame.set(payload, 6);
  else if (payload) {
    if (kind === "chord") payload.forEach((key, index) => view.setUint16(6 + index * 2, key, true));
    else if (kind === "click") {
      frame[6] = payload[0];
      frame[7] = payload[1];
    } else {
      view.setInt16(6, payload[0], true);
      view.setInt16(8, payload[1], true);
    }
  }
  return frame;
}

export function textBytes(text: string): number {
  return encoder.encode(text).length;
}
