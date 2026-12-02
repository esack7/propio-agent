import { createServer } from "node:http";

/** Disposable npm registry: candidate writes stay in memory; upstream is read-only. */
export async function disposableRegistry() {
  const packages = new Map();
  const tarballs = new Map();
  const server = createServer(async (request, response) => {
    try {
      const key = decodeURIComponent(request.url.slice(1));
      if (request.method === "PUT") {
        let body = "";
        for await (const chunk of request) body += chunk;
        const data = JSON.parse(body);
        const previous = packages.get(key) ?? { versions: {}, "dist-tags": {} };
        for (const [filename, attachment] of Object.entries(
          data._attachments ?? {},
        ))
          tarballs.set(
            `${key}/-/${filename.split("/").at(-1)}`,
            Buffer.from(attachment.data, "base64"),
          );
        Object.assign(previous.versions, data.versions);
        Object.assign(previous["dist-tags"], data["dist-tags"]);
        packages.set(key, previous);
        response.writeHead(201).end("{}");
      } else if (tarballs.has(key)) response.end(tarballs.get(key));
      else if (packages.has(key)) {
        const data = structuredClone(packages.get(key));
        for (const version of Object.values(data.versions))
          version.dist.tarball = `${url}/${key}/-/${version.dist.tarball.split("/").at(-1)}`;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(data));
      } else if (
        key.startsWith("@propio-ai/") &&
        !key.startsWith("@propio-ai/providers")
      ) {
        response.writeHead(404).end('{"error":"not found"}');
      } else {
        const upstream = await fetch(
          `https://registry.npmjs.org/${request.url.slice(1)}`,
          { signal: AbortSignal.timeout(60000) },
        );
        response.writeHead(upstream.status, {
          "content-type":
            upstream.headers.get("content-type") ?? "application/json",
        });
        response.end(Buffer.from(await upstream.arrayBuffer()));
      }
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    packages,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
