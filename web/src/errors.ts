export function isAuthenticationError(message: string): boolean {
  return /unauthorized|invalid controller credential|(?:auth(?:entication)?|token|credential).*(?:invalid|expired|fail|reject)/i.test(message);
}

export function errorMessage(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replaceAll("--key", "配对密钥");
  const translations: readonly [RegExp, string][] = [
    [/unauthorized|invalid controller credential/i, "连接凭证已失效（电脑端可能已重启），请重新配对"],
    [/another controller is active|controller busy/i, "已有其他设备正在控制电脑，请稍后重试"],
    [/pairing link expired, used, or invalid/i, "配对链接或密钥无效、已使用或已过期，请在电脑端重新获取"],
    [/too many pairing attempts/i, "配对尝试次数过多，请稍后再试"],
    [/invalid url/i, "请输入有效的配对链接或密钥"],
    [/replaced|ownership changed/i, "控制连接已被替换，请确认其他设备已停止控制后重新连接"],
    [/authentication timed out/i, "连接验证超时，请检查电脑端与网络后重新连接"],
    [/authentication|invalid.*credential/i, "连接验证失败，请重新配对"],
    [/origin|host not allowed/i, "连接地址不受信任，请直接打开电脑端提供的配对链接"],
    [/daemon.*disconnect/i, "电脑端连接已断开，输入结果可能不确定；请检查电脑后重新连接，不要重复发送"],
    [/daemon.*(?:offline|unavailable)|computer daemon/i, "电脑端未在线，请启动电脑端后重新连接"],
    [/(?:daemon|executor|websocket).*timed out|timeout|time.?out/i, "电脑端响应超时，输入结果可能不确定；请检查电脑后重新连接，不要重复发送"],
    [/(?:input|control) lease expired|controller idle/i, "连接已暂停，按键已自动释放，请重新连接"],
    [/non-contiguous sequence/i, "输入顺序异常，已暂停控制，请重新连接；不会重放输入"],
    [/release.*modifier|modifier.*held/i, "请先松开修饰键，再发送文本"],
    [/release held keys/i, "请先松开所有按键和鼠标键，再使用快捷键"],
    [/release mouse buttons/i, "请先松开鼠标按键，再执行点击"],
    [/text input failed|enter failed|input failed|executor|failed to release/i, "电脑端输入失败，结果可能不完整；请检查电脑后重新连接，不要重复发送"],
    [/failed to fetch|fetch failed|load failed|network|websocket|connection closed/i, "网络连接失败，请检查 Wi-Fi、电脑端和防火墙后重试"],
    [/abort/i, "连接请求已取消，请重试"],
    [/json|unexpected token|syntaxerror/i, "电脑端响应无效，请刷新页面或重新连接"],
  ];
  for (const [pattern, translation] of translations) {
    if (pattern.test(message)) return translation;
  }
  // Keep our actionable Chinese messages, never expose native/backend English diagnostics.
  return /[\u3400-\u9fff]/u.test(message) ? message : "操作未完成，请检查电脑端与网络后重试";
}
