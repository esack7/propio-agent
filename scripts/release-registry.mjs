import { createServer } from "node:http";
import { execFileSync } from "node:child_process";

async function readPackage(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

function storeAttachments(data, key, tarballs) {
  for (const [filename, attachment] of Object.entries(data._attachments ?? {}))
    tarballs.set(
      `${key}/-/${filename.split("/").at(-1)}`,
      Buffer.from(attachment.data, "base64"),
    );
}

async function storePackage(request, key, packages, tarballs) {
  const data = await readPackage(request);
  const previous = packages.get(key) ?? { versions: {}, "dist-tags": {} };
  storeAttachments(data, key, tarballs);
  Object.assign(previous.versions, data.versions);
  // npm's registry supplies this metadata after inspecting the uploaded bytes.
  // It is not a package.json field: pacote normalizes private fields away when
  // reading a local tarball, so embedding it cannot test registry installation.
  for (const version of Object.values(data.versions)) {
    const filename = version.dist.tarball.split("/").at(-1);
    const bytes = tarballs.get(`${key}/-/${filename}`);
    const entries = execFileSync("tar", ["-tzf", "-"], {
      input: bytes,
      encoding: "utf8",
    }).split("\n");
    version._hasShrinkwrap = entries.includes("package/npm-shrinkwrap.json");
  }
  Object.assign(previous["dist-tags"], data["dist-tags"]);
  // Model public npm first publication: staging cannot hide a new name.
  if (!packages.has(key))
    previous["dist-tags"].latest = Object.keys(data.versions)[0];
  packages.set(key, previous);
}

function servePackage(response, data, key, url) {
  const metadata = structuredClone(data);
  for (const version of Object.values(metadata.versions))
    version.dist.tarball = `${url}/${key}/-/${version.dist.tarball.split("/").at(-1)}`;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(metadata));
}

async function serveUpstream(request, response) {
  const upstream = await fetch(
    `https://registry.npmjs.org/${request.url.slice(1)}`,
    { signal: AbortSignal.timeout(60000) },
  );
  response.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
  });
  response.end(Buffer.from(await upstream.arrayBuffer()));
}

function isPrivateCandidate(key) {
  return (
    key.startsWith("@propio-ai/") && !key.startsWith("@propio-ai/providers")
  );
}

async function serveRead(request, response, key, packages, tarballs, url) {
  if (tarballs.has(key)) response.end(tarballs.get(key));
  else if (packages.has(key))
    servePackage(response, packages.get(key), key, url);
  else if (isPrivateCandidate(key))
    response.writeHead(404).end('{"error":"not found"}');
  else await serveUpstream(request, response);
}

async function updateTag(request, tags, name) {
  if (request.method === "PUT") tags[name] = await readPackage(request);
  if (request.method === "DELETE") delete tags[name];
}

async function serveTags(request, response, packages, tagMatch) {
  const tags = packages.get(tagMatch[1])?.["dist-tags"];
  if (!tags) return response.writeHead(404).end("{}");
  await updateTag(request, tags, tagMatch[2]);
  response.setHeader("content-type", "application/json");
  return response.end(JSON.stringify(tags));
}

async function routeRequest(request, response, packages, tarballs, url) {
  const key = decodeURIComponent(request.url.slice(1));
  const tagMatch = key.match(/^\-\/package\/(.+)\/dist-tags(?:\/(.+))?$/);
  if (tagMatch) {
    return serveTags(request, response, packages, tagMatch);
  }
  if (request.method === "PUT") {
    await storePackage(request, key, packages, tarballs);
    response.writeHead(201).end("{}");
  } else await serveRead(request, response, key, packages, tarballs, url);
}

/** Disposable npm registry: candidate writes stay in memory; upstream is read-only. */
export async function disposableRegistry() {
  const packages = new Map();
  const tarballs = new Map();
  const server = createServer(async (request, response) => {
    try {
      await routeRequest(request, response, packages, tarballs, url);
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
