export const encode = frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n';

export function parts(message) {
  const blocks = typeof message.content === 'string' ? [{type:'text', text:message.content}] : message.content;
  return blocks.flatMap(b => b.type === 'image'
    ? [{ type:'image', data:b.data, mimeType:b.mimeType }]
    : b.type === 'text' ? [{type:'text', text:b.text}] : []);
}
