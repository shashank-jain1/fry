import { createServer } from "node:http";
import { quote } from "./quote.js";

const server = createServer(async (request, response) => {
  const reply = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.method !== "POST" || request.url !== "/quote") return reply(404, { error: "not found" });
  try {
    let body = "";
    for await (const part of request) body += part;
    reply(200, quote(JSON.parse(body)));
  } catch (error) {
    reply(400, { error: error.message });
  }
});

server.listen(8080, () => console.log("Listening on port 8080"));
