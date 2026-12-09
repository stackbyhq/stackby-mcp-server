#!/bin/sh
# Pick a free port so parallel workspaces don't collide on the default 3001.
PORT=$(python3 -c "import socket; s=socket.socket(); s.bind(('',0)); p=s.getsockname()[1]; s.close(); print(p)")
export PORT
echo "Starting Stackby MCP HTTP server on port $PORT"
exec node dist/server-http.js
