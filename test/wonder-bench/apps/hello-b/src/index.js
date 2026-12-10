export default {
  fetch(request) {
    const url = new URL(request.url);
    return Response.json({ path: url.pathname, name: url.searchParams.get("name") });
  },
};
