// Loaded only by the loopback CI server. Permit HTTP only to its local stack.
// Provider requests terminate in this process. No credentials or SMS leave CI.
if (process.env.NEXT_PUBLIC_SUPABASE_URL !== "http://127.0.0.1:54321" || process.env.ZOOMCONNECT_TOKEN !== "synthetic-only") throw Error("Expected isolated SMS fixture");
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (["localhost","127.0.0.1","[::1]"].includes(url.hostname)) return localFetch(input, init);
  if (url.origin !== "https://www.zoomconnect.com") throw Error("External request blocked");
  if (url.pathname.endsWith("/account/balance")) return Response.json({creditBalance: 100});
  if (url.pathname.endsWith("/sms/send-bulk")) {
    const data = init?.body ? JSON.parse(init.body) : await input.json();
    return Response.json({sendSmsResponses: data.sendSmsRequests.map(m => ({ messageId: "fixture-" + m.dataField }))});
  }
  throw Error("Unexpected synthetic provider request");
};
