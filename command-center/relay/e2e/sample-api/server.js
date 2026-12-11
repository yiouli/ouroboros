import { createServer } from "node:http";

export const server = createServer((req, res) => {
  if (req.url === "/health") return res.end("ok");
  res.statusCode = 404;
  res.end("not found");
});
