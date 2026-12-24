import { createHash } from 'node:crypto';

// Minimal disposable server for the two request/response frames used in tests.
export function installBoundWebSocket(server, snapshot) {
  server.on('upgrade', (req, socket) => {
    const captured = snapshot(socket);
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    let buffer = Buffer.alloc(0);
    const send = (obj) => {
      if (socket.destroyed) return;
      const body = Buffer.from(JSON.stringify(obj));
      const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
      socket.write(Buffer.concat([header, body]));
    };
    captured.onConnected?.({ send, close: () => socket.destroy() });
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 6) {
        const opcode = buffer[0] & 15;
        let size = buffer[1] & 127, offset = 2;
        if (size === 126) { if (buffer.length < 8) return; size = buffer.readUInt16BE(2); offset = 4; }
        if (size === 127) { socket.destroy(); return; }
        const masked = (buffer[1] & 128) !== 0;
        if (!masked || buffer.length < offset + 4 + size) return;
        const mask = buffer.subarray(offset, offset + 4); offset += 4;
        const payload = Buffer.from(buffer.subarray(offset, offset + size));
        buffer = buffer.subarray(offset + size);
        for (let i = 0; i < size; i++) payload[i] ^= mask[i % 4];
        if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        if (opcode !== 1) continue;
        const frame = JSON.parse(payload.toString());
        if (frame._tag === 'Ping') { send({ _tag: 'Pong' }); continue; }
        if (frame._tag === 'Ack') { captured.onAck?.(frame.requestId); continue; }
        if (frame._tag !== 'Request') continue;
        if (captured.onRequest) {
          const value = captured.onRequest(frame.tag, frame.payload);
          send({ _tag: 'Exit', requestId: frame.id, exit: { _tag: 'Success', value } });
          continue;
        }
        const config = { environment: captured.environment, settings: captured.settings, ...captured.config };
        if (frame.tag === 'server.getConfig') {
          captured.onConfig?.();
          const respond = () => send({ _tag: 'Exit', requestId: frame.id, exit: { _tag: 'Success', value: config } });
          if (captured.gate) captured.gate.then(respond); else respond();
        }
        if (frame.tag === 'subscribeServerConfig') {
          captured.onSubscribeConfig?.();
          send({ _tag: 'Chunk', requestId: frame.id, values: [{ version: 1, type: 'snapshot', config }] });
        }
        if (frame.tag === 'orchestration.subscribeShell') {
          captured.onShell?.(frame.payload);
          send({ _tag: 'Chunk', requestId: frame.id, values: [{ kind: 'snapshot', snapshot: captured.shell }] });
        }
      }
    });
    socket.on('error', () => {});
  });
}
