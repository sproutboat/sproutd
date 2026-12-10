const NAMES = ["PLAIN", "SPACES", "EQUALS", "HASH", "MULTI", "BACKSLASH", "CR"];

const read = (name) => {
  try {
    return env[name] ?? null;
  } catch {
    return null;
  }
};

export default {
  fetch() {
    return Response.json(Object.fromEntries(NAMES.map((name) => [name, read(name)])));
  },
};
