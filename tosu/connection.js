// Both the overlay and setup page follow the counter's own origin, including
// non-default ports. No player data is sent over this connection.
export function listen({ frame, offline, online = () => {} }) {
  let socket, timer, closed = false;
  const url = new URL('/websocket/v2', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  function reconnect() {
    if (closed) return;
    offline();
    timer = setTimeout(connect, 2000);
  }
  function connect() {
    try { socket = new WebSocket(url.href); } catch { return reconnect(); }
    socket.onopen = online;
    socket.onclose = reconnect;
    socket.onmessage = event => {
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      if (!closed && Number.isInteger(data?.state?.number ?? data?.state)) frame(data);
    };
  }
  connect();
  return () => {
    closed = true;
    clearTimeout(timer);
    socket?.close();
  };
}
