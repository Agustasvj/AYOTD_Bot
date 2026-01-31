FROM node:20-alpine

# Install system dependencies needed by npm packages
RUN apk add --no-cache git openssl

WORKDIR /app

# Install Node dependencies first (better cache)
COPY package*.json ./
RUN npm install

# Copy the rest of the app
COPY . .

# App listens here
EXPOSE 10000

# Start bot directly
CMD ["node", "index.js"]
