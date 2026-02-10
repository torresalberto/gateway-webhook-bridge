FROM node:20-alpine

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Copy source code
COPY dist ./dist

# Create state directory
RUN mkdir -p /app/state

# Set environment variables
ENV NODE_ENV=production
ENV WEBHOOK_PORT=3001
ENV GATEWAY_PORT=3000
ENV MISSION_CONTROL_URL=http://localhost:3000
ENV HEALTH_CHECK_INTERVAL=30000
ENV RETRY_ATTEMPTS=3
ENV RETRY_DELAY=1000

# Expose port
EXPOSE 3001

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3001/health || exit 1

# Start the bridge
CMD ["node", "dist/index.js"]
