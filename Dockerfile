FROM node:20-alpine

WORKDIR /app

# Install dependencies first (better caching)
COPY package*.json ./
RUN npm install

# Copy the rest of the app
COPY . .

# Fly / Render / Heroku compatible port
EXPOSE 10000

# Start bot directly
CMD ["node", "index.js"]
