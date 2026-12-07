/** Reserve room for protocol metadata below the normal 12k inline cap. */
interface Message {
  text: string;
  truncated?: boolean;
}
export function historyMessageSize(messages: Message[]): number {
  return JSON.stringify(messages).length;
}
export function projectHistoryMessage<T extends Message>(
  message: T,
  budget: number,
): T {
  let text = message.text;
  while (
    JSON.stringify({ ...message, text, truncated: true }).length > budget &&
    text.length
  )
    text = text.slice(0, Math.floor(text.length * 0.8));
  // Do not end a projection in the middle of a UTF-16 surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return {
    ...message,
    text,
    truncated: message.truncated || text !== message.text,
  };
}

export function projectHistoryWarnings(warnings: string[]) {
  const shown: string[] = [];
  for (const warning of warnings) {
    if (JSON.stringify([...shown, warning]).length > 1500) break;
    shown.push(warning);
  }
  return { warnings: shown, warnings_omitted: warnings.length - shown.length };
}
