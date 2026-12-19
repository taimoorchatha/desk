// While `desk import` writes to desk.db, it holds desk's link socket, so a desk
// or a second import started meanwhile finds it there and refuses, as a second
// desk does (serve.ts). Every request is answered 503, with why. Unlike
// serveLinkSocket, it doesn't remove a file already there: its caller decides
// whether that file is stale.
export function holdLinkSocket(path: string, why: string) {
  // Created 0600, as serveLinkSocket does, so it is never open to others.
  const umask = process.umask(0o177);
  try {
    return Bun.serve({ unix: path, fetch: () => new Response(why, { status: 503 }) });
  } finally {
    process.umask(umask);
  }
}
