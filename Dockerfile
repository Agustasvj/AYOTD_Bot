FROM node:20-bullseye

RUN apt-get update && apt-get install -y

WORKDIR /app

COPY package*.json ./

RUN npm install

COPY . .

CMD ["node", "index.js"]
