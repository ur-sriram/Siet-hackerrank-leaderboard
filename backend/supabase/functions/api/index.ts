import { handleRequest } from "../_shared/api.ts";
import { readConfig } from "../_shared/core.ts";
import { createSupabaseDatabase } from "../_shared/db-supabase.ts";

const cfg = readConfig(Deno.env.toObject());
const db = createSupabaseDatabase({
  url: Deno.env.get("SUPABASE_URL") || "",
  serviceKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
});

Deno.serve(async (req: Request) => {
  try {
    return await handleRequest(req, cfg, db);
  } catch (err) {
    console.error("function crashed", err);
    return new Response(JSON.stringify({ error: "Internal server error." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
