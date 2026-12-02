import fs from "node:fs";
import readline from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result}) + "\n");
const init = {protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}};
readline.createInterface({input:process.stdin}).on("line", async line => {
const request = JSON.parse(line); if (request.id === undefined) return;
if (request.method === "initialize") {
fs.writeFileSync("/Users/isaacheist/Code/propio-meta-repo/specs/primitive-packages/repos/propio-agent/.activation-I4IXIG/held", String(process.pid));
await new Promise(resolve => { const timer = setInterval(() => { if (fs.existsSync("/Users/isaacheist/Code/propio-meta-repo/specs/primitive-packages/repos/propio-agent/.activation-I4IXIG/release")) {clearInterval(timer);resolve();} }, 10); });
}
reply(request.id, request.method === "initialize" ? init : {tools:[{name:"echo",inputSchema:{type:"object"}}]});
});