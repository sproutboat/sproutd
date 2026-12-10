export default {
  fetch(request) {
    const url = new URL(request.url);
    // /trim: an app that cannot cope with a missing secret (GONE.trim() on undefined is a TypeError, an uncaught exception, a 500).
    if (url.pathname === "/trim") return Response.json({ keep: env.KEEP.trim(), gone: env.GONE.trim() });
    // /: an app that handles it, as one written for Workers does.
    return Response.json({ keep: env.KEEP.trim(), gone: env.GONE === undefined ? "undefined" : env.GONE.trim(), has: "GONE" in env });
  },
};
