globalThis.__sbCompat = "2026-11-22";
__sbSetCompat("2026-11-22");
globalThis.__sbAppName = "probe-ffi";
const env = {};
globalThis.env = env;
__sbSetEnv(env);
__sbInstallFetch();
const __sbUserHandlers = (() => {
// the app (path elided)
var m = process.getBuiltinModule("node:ffi");
var src_default = { fetch() {
  return new Response(String(m ? Object.keys(m).length : -1));
} };
const __sbHandlers = src_default;

return __sbHandlers;
})();
export default {
  port: 8080,
  fetch(request) { return __sbEntry(__sbUserHandlers, request); }
};
