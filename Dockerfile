# Runs the stdio MCP server (src/mcp.ts) locally in a container, for MCP
# directories that build and inspect servers from source (e.g. Glama).
# Not used by the hosted service on Render, which runs `npm start`.
# Free tools work with no environment; paid tools need BUYER_PRIVATE_KEY
# (the caller's own Celo wallet key, read from the environment, never logged).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
CMD ["npx", "tsx", "src/mcp.ts"]
